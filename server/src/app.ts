import express from 'express';
import morgan from 'morgan';
import helmet from 'helmet';
import crypto from 'crypto';
import path from 'path';
import fs from 'fs';
import { Writable } from 'stream';
import type { IncomingMessage } from 'http';
import routes from './routes';
import { getBasePath } from './session';
import { ErrorCode } from './types';
import type { ErrorResponse } from './types';

/**
 * Resolves the built client's dist directory across layouts:
 *  - Packaged/bundled: main.cjs at <root>/dist-electron/, client at
 *    <root>/client/dist  => __dirname/../client/dist
 *  - Local monorepo (tsx): compiled or source server under <repo>/server/,
 *    client at <repo>/client/dist => __dirname/../../client/dist
 *  - cwd fallback for ad-hoc runs
 */
export function resolveClientDist(): string | null {
  const candidates = [
    path.join(__dirname, '../client/dist'),
    path.join(__dirname, '../../client/dist'),
    path.resolve(process.cwd(), 'client/dist'),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) || null;
}

/**
 * Subpath base (Docker reverse-proxy support). Read lazily inside createApp
 * via getBasePath(). `BASE_PATH=/siren` serves the UI + API under `/siren/`
 * (`/siren/api/...`). Defaults to `/` (root) for Electron + direct Docker
 * runs. The client must be built with the same value as VITE_BASE_PATH
 * (see client/vite.config.ts + client/src/lib/base.ts). Implemented in
 * session.ts so the session cookie Path can share it without a circular
 * app↔routes import; re-exported here for existing callers.
 */
export { getBasePath };

/** Length-safe constant-time comparison for the loopback token. */
function tokensMatch(
  received: string | string[] | undefined,
  expected: string
): boolean {
  const value = Array.isArray(received) ? received[0] : received;
  if (!value) return false;
  const a = Buffer.from(value);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

const MAX_LOG_BYTES = 5 * 1024 * 1024;

/**
 * Access log with size-based rotation. Rotation renames the active file to
 * `<name>.old` and reopens a fresh stream. Rotation is serialized: writes
 * are buffered while the old stream ends and the file is renamed, then
 * flushed to the new stream — the previous implementation reopened the
 * file before the old stream finished, so the late rename callback could
 * rename the NEW file to `.old` and leave the logger writing to a
 * vanished inode (and the hourly check would then return forever because
 * the log path no longer existed). Stream errors (disk full, permissions)
 * degrade to dropping log lines instead of crashing the process.
 */
function createRotatingAccessLog(logFile: string): Writable {
  let current: fs.WriteStream | null = null;
  // Non-null while a rotation is in flight: chunks queue here instead of
  // going to the closing stream.
  let queue: Buffer[] | null = null;

  const openStream = (): fs.WriteStream => {
    const stream = fs.createWriteStream(logFile, { flags: 'a' });
    stream.on('error', (err) => {
      console.error('[siren] Access log stream error:', err.message);
      if (current === stream) current = null;
    });
    return stream;
  };

  // Rotate at first open: no handle exists yet, so the rename always works.
  try {
    if (fs.existsSync(logFile) && fs.statSync(logFile).size > MAX_LOG_BYTES) {
      fs.renameSync(logFile, `${logFile}.old`);
    }
  } catch {
    // Best effort — keep logging into the existing file.
  }
  current = openStream();

  const rotating = new Writable({
    write(chunk, _encoding, callback) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      if (queue) {
        queue.push(buf);
        callback();
        return;
      }
      if (!current) {
        callback();
        return;
      }
      // Swallow write errors (ENOSPC etc.): passing the error to the
      // wrapper's callback emits an unhandled 'error' on this Writable and
      // crashes the process. Dropping the log line is the correct degrade;
      // the underlying stream's own error handler nulls `current` so the
      // interval reopen can recover later.
      current.write(buf, () => callback());
    },
  });

  let rotationInFlight = false;
  const rotate = async (): Promise<void> => {
    if (rotationInFlight) return;
    rotationInFlight = true;
    queue = [];
    const old = current;
    current = null;
    try {
      if (old) {
        await new Promise<void>((resolve) => old.end(() => resolve()));
      }
      try {
        fs.renameSync(logFile, `${logFile}.old`);
      } catch {
        // Windows may still hold the handle briefly; the oversized file
        // simply keeps appending and the next cycle retries.
      }
      current = openStream();
      const pending = queue;
      queue = null;
      for (const chunk of pending) current.write(chunk);
    } catch (err) {
      console.error('[siren] Access log rotation failed:', err);
      queue = null;
      if (!current) {
        try {
          current = openStream();
        } catch {
          current = null;
        }
      }
    } finally {
      rotationInFlight = false;
    }
  };

  setInterval(() => {
    try {
      // A stream that errored earlier (disk full, transient permission)
      // leaves `current` null with writes dropped — reopen unconditionally
      // so logging recovers without a restart instead of waiting for the
      // file to exceed the rotation size.
      if (!current && !rotationInFlight) {
        current = openStream();
        return;
      }
      if (!fs.existsSync(logFile) || fs.statSync(logFile).size <= MAX_LOG_BYTES) {
        return;
      }
      void rotate();
    } catch {
      // Never let log maintenance break request handling.
    }
  }, 60 * 60 * 1000).unref();

  return rotating;
}

/**
 * Builds the configured Express app. All environment-dependent config is read
 * HERE (not at module top-level) so bundling main + server into one file
 * can't produce load-order bugs.
 *
 * Environment:
 *   SIREN_TOKEN     - when set, all /api routes require this header value
 *                     (injected by the Electron protocol handler; blocks
 *                     other local processes from using our proxy).
 *                     ELECTRON-ONLY: never set this in Docker — browsers have
 *                     no way to send it, so every /api call would 403. Docker
 *                     intentionally runs open and relies on the session cookie.
 *   SIREN_LOG_FILE  - when set, access logs go to this file instead of stdout
 *   NODE_ENV        - 'development' relaxes CSP for Vite dev injection
 *   BASE_PATH       - subpath mount (e.g. `/siren`) for reverse-proxy setups.
 *                     Must match the client's VITE_BASE_PATH build value.
 *                     Defaults to `/` (root).
 */
export function createApp(): express.Express {
  const app = express();
  const NODE_ENV = process.env.NODE_ENV || 'production';
  // Express defaults its env to NODE_ENV at first request, but set it
  // explicitly so error verbosity matches the CSP NODE_ENV decision.
  app.set('env', NODE_ENV);
  const BASE_PATH = getBasePath();
  const API_MOUNT = BASE_PATH === '/' ? '/api' : `${BASE_PATH}/api`;

  // Trust the upstream reverse-proxy hop count when Siren runs behind a TLS
  // reverse proxy (Caddy, Nginx, Traefik, ...). Leave unset (0) for direct
  // exposure. Needed so req.secure / rate-limiter client IPs are correct.
  const trustProxyRaw = Number(process.env.TRUST_PROXY || 0);
  const trustProxy = Number.isFinite(trustProxyRaw) && trustProxyRaw >= 0 ? Math.floor(trustProxyRaw) : 0;
  if (String(process.env.TRUST_PROXY ?? '') !== '' && trustProxy === 0 && process.env.TRUST_PROXY !== '0') {
    console.warn('[siren] Invalid TRUST_PROXY, falling back to 0');
  }
  app.set('trust proxy', trustProxy);

  // Security headers. upgrade-insecure-requests is disabled: it rewrites
  // subresources to https:// which breaks plain-http serving, and is
  // pointless behind the app:// custom scheme. HSTS is likewise inert here.
  // originAgentCluster MUST stay off: the header crashes Chromium when the
  // renderer issues its next request on a non-standard scheme like app://
  // (the forwarder strips it defensively too — see electron/main.ts).
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          upgradeInsecureRequests: null,
          // Media (audio) and images stream through /api/proxy, so 'self'
          // covers them. Blob/data are needed for audio element edge cases.
          mediaSrc: ["'self'", 'blob:'],
          imgSrc: ["'self'", 'data:', 'blob:'],
          // Vite dev server injects inline scripts/styles during development.
          ...(NODE_ENV === 'development'
            ? {
                scriptSrc: ["'self'", "'unsafe-inline'", "'unsafe-eval'"],
                styleSrc: ["'self'", "'unsafe-inline'"],
              }
            : {}),
        },
      },
      hsts: false,
      originAgentCluster: false,
    })
  );

  // Redact query strings from logs — only log req.path, never query params
  // (tokens/credentials must never hit disk). Route to a file in packaged
  // apps where stdout is invisible.
  morgan.token('url', (req: IncomingMessage) => {
    const url = req.url || '';
    return url.split('?')[0];
  });
  const logFile = process.env.SIREN_LOG_FILE;
  if (logFile) {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    app.use(morgan(':method :url :status', { stream: createRotatingAccessLog(logFile) }));
  } else {
    app.use(morgan(':method :url :status'));
  }

  // Health check (unauthenticated — used by tooling).
  // NOTE: Docker intentionally leaves this unauthenticated so the container
  // healthcheck works without a session. Only bind 0.0.0.0 when intended.
  app.get(`${API_MOUNT}/health`, (_req, res) => {
    res.json({ status: 'ok' });
  });

  // Loopback token guard: when SIREN_TOKEN is set (always, in packaged
  // Electron builds), every API route requires the matching header. The
  // Electron protocol handler injects it; other local processes don't know
  // it, so they cannot use Siren as a proxy or attempt logins through it.
  // Docker/standalone never sets this (see env docs above).
  const expectedToken = process.env.SIREN_TOKEN;
  if ('SIREN_TOKEN' in process.env && !expectedToken) {
    console.warn('[siren] SIREN_TOKEN is set but empty — token guard disabled (config error)');
  }
  if (expectedToken) {
    if (process.env.NODE_ENV === 'production' && process.env.SIREN_DATA_DIR === '/data') {
      // Docker layout (/data volume) with a token set means SIREN_TOKEN
      // leaked into Docker env, which would 403 every browser /api call.
      console.warn('[siren] SIREN_TOKEN is set with Docker data dir (/data) — browsers cannot send it; unset SIREN_TOKEN in Docker');
    }
    app.use(API_MOUNT, (req, res, next) => {
      if (tokensMatch(req.headers['x-siren-token'], expectedToken)) return next();
      res.status(403).json({
        error: 'Forbidden',
        code: ErrorCode.FORBIDDEN,
      } satisfies ErrorResponse);
    });
  }

  // Warn when a TLS proxy is likely in front but trust proxy is off: the
  // session cookie would miss Secure and rate limits would share one bucket.
  // Module-level flag: req is per-request, so a req-attached flag would spam
  // on every proxied image/audio chunk.
  let protoWarned = false;
  app.use(API_MOUNT, (req, _res, next) => {
    if (
      !protoWarned &&
      trustProxy === 0 &&
      req.headers['x-forwarded-proto'] === 'https' &&
      !req.secure
    ) {
      protoWarned = true;
      console.warn('[siren] X-Forwarded-Proto:https seen with TRUST_PROXY=0 — set TRUST_PROXY so Secure cookies and rate-limit IPs are correct');
    }
    next();
  });

  // CSRF backstop for cookie-authenticated mutations. SameSite=Lax already
  // withholds the cookie on cross-site POSTs, but a same-site attacker
  // (e.g. a controlled sibling subdomain in Docker hosting) can still send
  // credentialed simple requests. Browser mutations must look same-origin:
  // Sec-Fetch-Site present and not cross-site, and Origin (when sent) must
  // match Host. Non-browser clients send neither and are unaffected.
  // Electron is unaffected: the protocol forwarder whitelists neither
  // header. Dev is exempt because Vite's /api proxy forwards the dev
  // origin (5177) against the API host (5176) — a guaranteed mismatch.
  if (NODE_ENV !== 'development') {
    app.use(API_MOUNT, (req, res, next) => {
      if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
        return next();
      }
      const forbidden = () =>
        res.status(403).json({ error: 'Forbidden', code: ErrorCode.FORBIDDEN } satisfies ErrorResponse);
      if (req.headers['sec-fetch-site'] === 'cross-site') return forbidden();
      const origin = req.headers.origin;
      if (origin) {
        let originUrl: URL;
        try {
          originUrl = new URL(origin);
        } catch {
          return forbidden();
        }
        const originHost = originUrl.host;
        // Expected host: behind a trusted proxy, X-Forwarded-Host carries
        // the public authority (a Host-rewriting proxy like nginx's default
        // $proxy_host would otherwise mismatch every browser Origin and
        // 403 all mutations). Case-insensitive compare; no Host at all
        // (non-browser HTTP/1.0) can't be checked — let it through.
        // Normalize the scheme's default port: URL.host strips :443/:80 for
        // https/http Origins, but a literal Host header may keep it.
        // LAST X-Forwarded-Host value (nearest trusted proxy), not the
        // first: with append-style proxies a client-supplied first value
        // would be preserved ahead of the proxy's own assertion and could
        // be spoofed to match an evil Origin.
        const forwarded =
          trustProxy > 0 ? String(req.headers['x-forwarded-host'] || '').split(',').pop()?.trim() : '';
        let expectedHost = (forwarded || req.headers.host || '').toLowerCase();
        if (originUrl.protocol === 'https:' && expectedHost.endsWith(':443')) {
          expectedHost = expectedHost.slice(0, -4);
        } else if (originUrl.protocol === 'http:' && expectedHost.endsWith(':80')) {
          expectedHost = expectedHost.slice(0, -3);
        }
        if (expectedHost && originHost.toLowerCase() !== expectedHost) return forbidden();
      }
      return next();
    });
  }

  // API routes (order matters: auth before proxy)
  app.use(API_MOUNT, routes);

  // Serve the built client when present (packaged app + standalone prod).
  // Mounted at BASE_PATH so subpath builds resolve /<base>/assets/... and
  // /<base>/api/... from the same origin.
  const clientDistPath = resolveClientDist();
  if (clientDistPath) {
    console.log(`[siren] Serving client from ${clientDistPath} at ${BASE_PATH}`);
    if (BASE_PATH === '/') {
      app.use(express.static(clientDistPath, { index: false }));
    } else {
      app.use(BASE_PATH, express.static(clientDistPath, { index: false }));
      // Convenience: root redirects to the subpath so a bare host:port hit
      // doesn't 404 confusingly. (No redirect needed for the bare base
      // itself: express.static 301s directory paths to the trailing-slash
      // form, and an explicit app.get(BASE_PATH) would also match BASE_PATH
      // + '/' under non-strict routing and self-redirect forever.)
      app.get('/', (_req, res) => {
        res.redirect(`${BASE_PATH}/`);
      });
    }

    // SPA fallback — serve index.html for client-side routing.
    // Guard against accidentally swallowing unknown /api routes.
    const fallbackPattern = BASE_PATH === '/' ? '*' : `${BASE_PATH}/*`;
    app.get(fallbackPattern, (req, res, next) => {
      // Decode for the API-prefix test so encoded spellings (/api%2Fhealth)
      // can't slip past it into the SPA shell.
      let decodedPath = req.path;
      try {
        decodedPath = decodeURIComponent(req.path);
      } catch {
        // keep raw path
      }
      if (decodedPath === API_MOUNT || decodedPath.startsWith(`${API_MOUNT}/`)) {
        // Answer directly with the JSON shape instead of next(): for
        // encoded spellings (/api%2Fhealth) the /api-mounted 404 handler
        // itself doesn't match and fallthrough would be Express's HTML 404.
        // Normal /api/* misses reach the same shape via that handler.
        return res
          .status(404)
          .json({ error: 'Not found', code: ErrorCode.NOT_FOUND } satisfies ErrorResponse);
      }
      // Missing static assets should 404, not return the HTML shell with
      // a 200. Scoped to the assets directory so dotted client-route params
      // (e.g. /album/<id-with-dots>) still receive the SPA shell.
      const assetPrefix = BASE_PATH === '/' ? '/assets/' : `${BASE_PATH}/assets/`;
      const lastSegment = decodedPath.slice(decodedPath.lastIndexOf('/') + 1);
      if (decodedPath.startsWith(assetPrefix) && /\.[a-z0-9]+$/i.test(lastSegment)) {
        return res
          .status(404)
          .json({ error: 'Not found', code: ErrorCode.NOT_FOUND } satisfies ErrorResponse);
      }
      res.sendFile(path.join(clientDistPath, 'index.html'));
    });
  } else {
    console.warn('[siren] Client dist not found — static serving disabled.');
  }

  // 404 handler for unmatched API routes
  app.use(API_MOUNT, (_req, res) => {
    res.status(404).json({ error: 'Not found', code: ErrorCode.NOT_FOUND } satisfies ErrorResponse);
  });

  // Central JSON error handler. Without this, body-parser failures
  // (malformed JSON, payload too large) and synchronous route throws fall
  // through to Express' default HTML handler — leaking stack traces in
  // development and breaking the client's {error, code} contract. Body
  // parser errors carry a 4xx status; everything else is a generic 500
  // (details logged server-side only).
  app.use(
    (
      err: Error & { status?: number; statusCode?: number; type?: string },
      _req: express.Request,
      res: express.Response,
      next: express.NextFunction
    ) => {
      if (res.headersSent) return next(err);
      const status =
        typeof err.status === 'number' && err.status >= 400 && err.status < 600
          ? err.status
          : typeof err.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 600
            ? err.statusCode
            : 500;
      if (status >= 500) {
        // Narrow log shape: whole-error logging would dump axios error
        // configs (Authorization headers) if one ever escaped its catch.
        console.error('[siren] Unhandled request error:', {
          name: err.name,
          message: err.message,
          status,
        });
        return res
          .status(500)
          .json({ error: 'Internal server error', code: ErrorCode.INTERNAL_ERROR } satisfies ErrorResponse);
      }
      const message =
        err.type === 'entity.parse.failed'
          ? 'Malformed request body'
          : err.type === 'entity.too.large'
            ? 'Request body too large'
            : 'Bad request';
      return res
        .status(status)
        .json({ error: message, code: ErrorCode.BAD_REQUEST } satisfies ErrorResponse);
    }
  );

  return app;
}
