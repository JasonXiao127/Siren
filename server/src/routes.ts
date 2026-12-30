import { Router, Request, Response, NextFunction, raw, json } from 'express';
import axios, { AxiosError, AxiosResponse } from 'axios';
import dns from 'dns';
import rateLimit from 'express-rate-limit';
import {
  ErrorCode,
  LoginRequest,
  JellyfinAuthResponse,
  LoginSuccessResponse,
  RestoreRequest,
} from './types';
import type { ErrorResponse } from './types';
import {
  createSession,
  deleteSession,
  ensureRestoreToken,
  matchRestoreToken,
  rotateRestoreToken,
  getSession,
  getBasePath,
  parseCookies,
  cookieOptions,
  cookieClearOptions,
  SESSION_COOKIE_NAME,
} from './session';

const router = Router();

/** Sends the shared `{error, code}` failure shape with an unchanged message. */
function sendError(res: Response, status: number, error: string, code: ErrorCode): Response {
  const body: ErrorResponse = { error, code };
  return res.status(status).json(body);
}

const CLIENT_NAME = 'Siren';
// Kept in sync with the app version via the SIREN_APP_VERSION esbuild define
// (see scripts/build-electron.mjs); falls back for standalone runs.
const CLIENT_VERSION_RAW = process.env.SIREN_APP_VERSION || '1.1.1';

// Jellyfin 12 requires the modern `Authorization: MediaBrowser …` header.
// Legacy methods (X-Emby-Authorization, X-Emby-Token, X-MediaBrowser-Token,
// api_key) are disabled by default (EnableLegacyAuthorization=false) and will
// be removed entirely in a future release. This header shape works back to
// Jellyfin 10.8, but Siren officially targets 12+ only.
function sanitizeHeaderValue(value: string | undefined, maxLen = 64): string {
  return typeof value === 'string' ? value.replace(/["\r\n,]/g, '').slice(0, maxLen) : '';
}

const DEVICE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

function buildAuthorizationHeader(deviceId: string, token?: string): string {
  // Read lazily so bundling can't produce load-order bugs.
  const deviceName = sanitizeHeaderValue(process.env.SIREN_DEVICE_NAME || 'Siren Desktop');
  const safeDeviceId = sanitizeHeaderValue(deviceId);
  const safeVersion = sanitizeHeaderValue(CLIENT_VERSION_RAW, 32);
  const base =
    `MediaBrowser Client="${CLIENT_NAME}", Device="${deviceName}", DeviceId="${safeDeviceId}", Version="${safeVersion}"`;
  return token ? `${base}, Token="${sanitizeHeaderValue(token, 256)}"` : base;
}

// ---------------------------------------------------------------------------
// URL validation
//
// Per-target threat model: on desktop the proxy is only reachable from this
// machine (loopback bind + per-launch token header), single-user. In Docker
// it is network-reachable and cookie-only, so treat it as web-hosted —
// except that users self-host Jellyfin on localhost or another LAN box, so
// private/loopback targets are allowed anyway. Either way we keep a minimal
// guard: strict http/https protocol and link-local addresses (169.254.0.0/16,
// fe80::/10) which have no legitimate use here. Every redirect hop is
// re-validated before following.
// ---------------------------------------------------------------------------

const BLOCKED_IPV4_RE = /^(169\.254\.|0\.)/;

/** Extracts the embedded IPv4 from IPv4-mapped/compatible IPv6 forms
 * (`::ffff:169.254.1.1`, `::ffff:a9fe:0101`), which Node's URL parser
 * serializes in hex-pair form — the textual IPv4 checks would miss them. */
function embeddedIpv4(host: string): string | null {
  const dotted = host.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (dotted?.[1]) return dotted[1];
  const hex = host.match(/^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex?.[1] && hex[2]) {
    const hi = parseInt(hex[1], 16);
    const lo = parseInt(hex[2], 16);
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  }
  return null;
}

/** True for link-local / unspecified textual addresses in any spelling. */
function isBlockedAddress(host: string): boolean {
  if (host === '::' || host === '0' || host === '0.0.0.0') return true;
  if (BLOCKED_IPV4_RE.test(host)) return true;
  // Full fe80::/10 range (fe80–febf), not just the fe80: prefix.
  if (/^(fe[89ab][0-9a-f]*:)/.test(host)) return true;
  const v4 = embeddedIpv4(host);
  return v4 !== null && BLOCKED_IPV4_RE.test(v4);
}

/**
 * Resolves the hostname and reports whether ANY record lands on a blocked
 * address. Textual checks alone miss DNS rebinding (a name that resolves
 * clean at login, then flips to 169.254.169.254). Checking per use — login
 * and every proxy request — collapses that window to the resolve/connect
 * race inside a single request. Resolution *errors* fail open (return
 * false): the subsequent connection fails identically and surfaces as a
 * proper unreachable error instead of a misleading blocked-URL error.
 * IP literals skip DNS and are decided textually.
 */
/** Canonical compressed form via WHATWG URL serialization, so expanded
 * spellings from the resolver (0:0:0:0:0:ffff:a9fe:0101) hit the same
 * predicates as URL-parsed literals (::ffff:a9fe:101). */
function canonicalAddress(address: string): string {
  try {
    return new URL(`http://[${address}]`).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  } catch {
    return address.toLowerCase();
  }
}

// Short-TTL cache of CLEAN resolutions only: image galleries otherwise pay
// a getaddrinfo per request. Blocked results are never cached (a name that
// turns bad must be seen immediately); the 5s window slightly widens the
// rebind race that already exists between check and connect.
const cleanDnsCache = new Map<string, number>();
const CLEAN_DNS_CACHE_MS = 5000;

async function resolvesToBlockedAddress(hostname: string, useCache = true): Promise<boolean> {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (/^[0-9a-f:.]+$/.test(host) && (host.includes(':') || /^\d+\.\d+\.\d+\.\d+$/.test(host))) {
    return isBlockedAddress(canonicalAddress(host));
  }
  if (useCache) {
    const cachedUntil = cleanDnsCache.get(host);
    if (cachedUntil !== undefined && cachedUntil > Date.now()) return false;
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('dns lookup timed out')), 3000);
      timer.unref?.();
    });
    const records = await Promise.race([
      dns.promises.lookup(host, { all: true, verbatim: true }),
      timeout,
    ]);
    const blocked = records.some((record) => isBlockedAddress(canonicalAddress(record.address)));
    if (!blocked && useCache) {
      // Bound growth: distinct hostnames (login endpoint is reachable by
      // many IPs) would otherwise accumulate forever — expired entries are
      // only overwritten when the same host recurs. Wholesale clear at a
      // generous cap; entries are 5s hints, losing them costs one lookup.
      if (cleanDnsCache.size > 512) cleanDnsCache.clear();
      cleanDnsCache.set(host, Date.now() + CLEAN_DNS_CACHE_MS);
    }
    return blocked;
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Best-effort Jellyfin token revocation. The persisted serverUrl is
 * re-validated (textual + DNS) before use: rows come from disk, and the
 * proxy validates per-request — revocation must not be the one path that
 * POSTs a token to an arbitrary/unvalidated persisted URL (tampered row,
 * or a name that flipped to a blocked address during a long-lived
 * session). Never throws; failures are ignored (the token expires
 * Jellyfin-side regardless).
 */
async function revokeJellyfinToken(serverUrl: string, deviceId: string, token: string): Promise<void> {
  const validated = validateServerUrl(serverUrl);
  if (!validated) return;
  if (await resolvesToBlockedAddress(validated.hostname, false)) return;
  try {
    await axios.post(`${validated.toString().replace(/\/$/, '')}/Sessions/Logout`, {}, {
      headers: { Authorization: buildAuthorizationHeader(deviceId, token) },
      timeout: 5000,
      maxRedirects: 0,
      maxContentLength: 64 * 1024,
      maxBodyLength: 64 * 1024,
    });
  } catch {
    // Ignore — best effort only.
  }
}

/** Same host:port and same scheme, or an http→https upgrade (never downgrade). */
function isSameOriginOrUpgrade(base: URL, next: URL): boolean {
  if (base.host !== next.host) return false;
  if (base.protocol === next.protocol) return true;
  return base.protocol === 'http:' && next.protocol === 'https:';
}

function validateServerUrl(serverUrl: string): URL | null {
  try {
    const url = new URL(serverUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return null;
    }
    // Reject embedded credentials — they would persist into session.serverUrl
    // and be sent to axios on every proxied request.
    if (url.username || url.password) {
      return null;
    }
    // Node's URL.hostname retains brackets for IPv6 literals ([fe80::1]).
    // Strip them, then apply the blocked-address predicate (link-local,
    // unspecified, IPv4-mapped equivalents — bare "0" dials the wildcard
    // but doesn't match /^0\./).
    const rawHost = url.hostname.toLowerCase();
    const host = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
    if (isBlockedAddress(host)) {
      return null;
    }
    return url;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Rate limiting
// ---------------------------------------------------------------------------

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  limit: 20, // 20 login attempts per 15 min per IP
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: {
    error: 'Too many login attempts. Please try again later.',
    code: ErrorCode.RATE_LIMITED,
  } satisfies ErrorResponse,
});

// Restore runs once per boot, but several devices can share one NAT IP.
// Generous enough not to lock out a household; still bounded against token
// guessing (the tokens are 256-bit, so this is defense in depth).
const restoreLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 120,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: {
    error: 'Too many restore attempts. Please sign in again.',
    code: ErrorCode.RATE_LIMITED,
  } satisfies ErrorResponse,
});

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

// POST /api/auth/login
router.post(
  '/auth/login',
  loginLimiter,
  json({ limit: '10kb' }),
  async (req: Request, res: Response) => {
    // req.body can be undefined/null if the JSON parser was skipped or a
    // future parser change stops being strict — destructuring either inside
    // an async handler throws before the try and, under Express 4, becomes
    // an unhandled rejection that kills the process.
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as LoginRequest;
    const { serverUrl, username, password, deviceId } = body;

    if (
      typeof serverUrl !== 'string' || !serverUrl ||
      typeof username !== 'string' || !username ||
      typeof password !== 'string' || !password ||
      typeof deviceId !== 'string' || !deviceId
    ) {
      return sendError(res, 400, 'Missing required fields', ErrorCode.AUTH_MISSING_FIELDS);
    }

    if (!DEVICE_ID_RE.test(deviceId)) {
      return sendError(res, 400, 'Invalid device ID', ErrorCode.AUTH_BAD_DEVICE_ID);
    }

    const validatedUrl = validateServerUrl(serverUrl);
    if (!validatedUrl) {
      return sendError(res, 400, 'Invalid server URL', ErrorCode.AUTH_BAD_URL);
    }
    // Login is rate-limited and low-frequency: skip the clean-cache so a
    // name flipping to a blocked address right after a proxy-verified
    // clean lookup is still caught here.
    if (await resolvesToBlockedAddress(validatedUrl.hostname, false)) {
      return sendError(res, 400, 'Invalid server URL', ErrorCode.AUTH_BAD_URL);
    }

    try {
      const response = await axios.post<JellyfinAuthResponse>(
        `${validatedUrl.toString().replace(/\/$/, '')}/Users/AuthenticateByName`,
        {
          Username: username,
          Pw: password,
        },
        {
          headers: {
            'Content-Type': 'application/json',
            'Authorization': buildAuthorizationHeader(deviceId),
          },
          timeout: 10000,
          // Never follow redirects on auth calls: axios would replay the
          // POST (credentials included on 307/308) to an unvalidated
          // target, bypassing validateServerUrl entirely. A 3xx here is
          // an upstream error (502 via the catch below), not a login.
          maxRedirects: 0,
          maxContentLength: 256 * 1024,
          maxBodyLength: 256 * 1024,
        }
      );

      const data = response.data as JellyfinAuthResponse | undefined;
      // Validate the upstream shape: a captive portal, proxy page, or
      // unexpected Jellyfin version would otherwise throw mid-handler and
      // leave the request hanging forever (Express 4 doesn't catch async
      // throws).
      if (
        !data ||
        typeof data.AccessToken !== 'string' ||
        !data.User ||
        typeof data.User.Id !== 'string' ||
        typeof data.User.Name !== 'string'
      ) {
        return sendError(
          res,
          502,
          'Unexpected response from Jellyfin server',
          ErrorCode.UPSTREAM_BAD_RESPONSE
        );
      }

      const { session, replaced, restoreToken } = createSession({
        serverUrl: validatedUrl.toString().replace(/\/$/, ''),
        token: data.AccessToken,
        deviceId,
        userId: data.User.Id,
        userName: data.User.Name,
      });
      // Revoke orphaned Jellyfin tokens from replaced/LRU-evicted rows so
      // re-login doesn't leave live tokens until Jellyfin-side expiry.
      // Best-effort, don't block login.
      for (const old of replaced) {
        void revokeJellyfinToken(old.serverUrl, old.deviceId, old.token);
      }

      // The renderer reaches us exclusively via the loopback server behind
      // the app:// protocol handler — there is no TLS hop to protect, and a
      // Secure flag risks rejection by the cookie jar on the custom scheme.
      // Behind a TLS-terminating proxy req.secure is true (requires TRUST_PROXY),
      // so the cookie gets Secure there automatically.
      res.cookie(SESSION_COOKIE_NAME, session.id, cookieOptions(req.secure === true));

      const result: LoginSuccessResponse = {
        user: {
          id: data.User.Id,
          name: data.User.Name,
        },
        serverUrl: session.serverUrl,
        restoreToken,
      };

      return res.json(result);
    } catch (error) {
      const axiosError = error as AxiosError;
      // Server-side diagnostics only: the axios code separates DNS/TLS/refused
      // failures, and the status identifies upstream HTTP errors. Never log or
      // return the upstream body — it may contain server internals.
      console.warn('[siren] Login upstream failure:', {
        code: axiosError.code,
        status: axiosError.response?.status,
      });
      if (axiosError.response) {
        const status = axiosError.response.status;
        if (status === 401) {
          return sendError(
            res,
            401,
            'Invalid username or password',
            ErrorCode.AUTH_BAD_CREDENTIALS
          );
        }
        if (status === 404) {
          return sendError(
            res,
            404,
            'Server not found — check the URL',
            ErrorCode.AUTH_SERVER_NOT_FOUND
          );
        }
        if (status >= 300 && status < 400) {
          // Redirects are never followed on auth calls (credential replay
          // to unvalidated targets). Front doors that rely on a 307/308
          // (http→https upgrade, slash normalization) need the final URL
          // entered directly — say so instead of a generic server error.
          return sendError(
            res,
            502,
            'Server redirected the request — enter the final URL (after any redirect) instead',
            ErrorCode.UPSTREAM_BAD_GATEWAY
          );
        }
        // Don't reflect arbitrary upstream statuses (may leak internals);
        // normalize to a generic bad-gateway.
        return sendError(
          res,
          502,
          'Jellyfin server error — please try again',
          ErrorCode.UPSTREAM_BAD_GATEWAY
        );
      }
      if (axiosError.code === 'ECONNABORTED') {
        return sendError(
          res,
          504,
          'Server unreachable — check the URL and try again',
          ErrorCode.UPSTREAM_TIMEOUT
        );
      }
      return sendError(
        res,
        502,
        'Server unreachable — check the URL and try again',
        ErrorCode.UPSTREAM_UNREACHABLE
      );
    }
  }
);

// POST /api/auth/restore — cookie-less re-authentication for browsers that
// drop cookies between runs. The client keeps a high-entropy token in
// localStorage (which survives where the cookie does not) and trades it for a
// fresh httpOnly session cookie. The token is matched against a hash on the
// server, so sessions.json never holds a usable bearer value.
router.post(
  '/auth/restore',
  restoreLimiter,
  json({ limit: '2kb' }),
  (req: Request, res: Response) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as RestoreRequest;
    const { token } = body;
    if (!token || typeof token !== 'string') {
      return sendError(res, 400, 'Missing restore token', ErrorCode.AUTH_MISSING_FIELDS);
    }

    const match = matchRestoreToken(token);
    if (!match) {
      // Unknown, expired, or pre-restore-token session: the client must sign
      // in again. Deliberately identical for all causes (no oracle).
      return sendError(res, 401, 'Not authenticated', ErrorCode.AUTH_INVALID_RESTORE_TOKEN);
    }
    const { session } = match;

    res.cookie(SESSION_COOKIE_NAME, session.id, cookieOptions(req.secure === true));
    // Rotate on every successful restore: the presented token is retired
    // (brief grace window for racing tabs) and the replacement goes back to
    // the client, bounding replay of a leaked localStorage token. A match
    // via the previous token inside the grace window does not rotate again
    // and returns no token — the presenting client still holds the
    // previous token, valid until the window closes.
    const restoreToken = match.current ? rotateRestoreToken(session) : undefined;
    return res.json({
      user: { id: session.userId, name: session.userName },
      serverUrl: session.serverUrl,
      ...(restoreToken ? { restoreToken } : {}),
    });
  }
);

// GET /api/auth/session — boot probe: validates the httpOnly cookie without
// exposing the token. Lets the client gate ProtectedLayout on the real
// server session instead of localStorage alone (avoids authed-UI flash).
router.get('/auth/session', (req: Request, res: Response) => {
  const cookies = parseCookies(req.headers.cookie);
  const sessionId = cookies[SESSION_COOKIE_NAME];
  const session = sessionId ? getSession(sessionId) : null;
  if (!session) {
    return sendError(res, 401, 'Not authenticated', ErrorCode.NOT_AUTHENTICATED);
  }
  // Browsers never report cookie age back, so reissue on every probe to keep
  // the cookie's Max-Age aligned with the server's sliding session TTL.
  res.cookie(SESSION_COOKIE_NAME, session.id, cookieOptions(req.secure === true));
  // A session created before restore tokens existed has no hash yet. Mint one
  // now and hand it to the client so an already-signed-in browser survives
  // its next cookie wipe without a fresh login.
  const restoreToken = ensureRestoreToken(session);
  return res.json({
    user: { id: session.userId, name: session.userName },
    serverUrl: session.serverUrl,
    ...(restoreToken ? { restoreToken } : {}),
  });
});

// POST /api/auth/logout
router.post('/auth/logout', async (req: Request, res: Response) => {
  const cookies = parseCookies(req.headers.cookie);
  const sessionId = cookies[SESSION_COOKIE_NAME];
  const session = sessionId ? getSession(sessionId) : null;

  if (session) {
    // Best-effort revocation of the Jellyfin access token so it can't be
    // used after logout (re-validates the persisted URL first — see
    // revokeJellyfinToken). Local deletion proceeds either way.
    await revokeJellyfinToken(session.serverUrl, session.deviceId, session.token);
    deleteSession(session.id);
  }

  // Only clear the cookie when THIS request actually terminated a live
  // session. If the presented session was already gone (replaced by a
  // re-login, expired), this request was dispatched with the OLD cookie
  // and may complete AFTER the browser stored a NEW session cookie —
  // clearing here would delete the fresh login's cookie. A stale cookie
  // left by skipping is harmless: the next login overwrites same-name.
  if (session) {
    res.clearCookie(SESSION_COOKIE_NAME, cookieClearOptions(req.secure === true));
    // Also clear the legacy Path=/ cookie from pre-BASE_PATH-cookie installs:
    // under a subpath mount it would otherwise keep being sent (and, before
    // parseCookies went first-wins, shadow the fresh cookie) until it aged out.
    if (getBasePath() !== '/') {
      res.clearCookie(SESSION_COOKIE_NAME, { ...cookieClearOptions(req.secure === true), path: '/' });
    }
  }
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Proxy
// ---------------------------------------------------------------------------

function destroyStream(data: unknown): void {
  const stream = data as { destroy?: () => void } | null;
  if (stream && typeof stream.destroy === 'function') {
    stream.destroy();
  }
}

/**
 * Buffers an upstream error stream (bounded) so JSON API failures can be
 * normalized to Siren's `{error, code}` shape. Success bodies are never
 * buffered — they stream straight through.
 */
function readUpstreamErrorText(data: unknown, maxBytes = 65536): Promise<string> {
  return new Promise((resolve) => {
    const stream = data as {
      on?: (event: string, listener: (...args: never[]) => void) => void;
      destroy?: () => void;
    } | null;
    if (!stream || typeof stream.on !== 'function') {
      resolve('');
      return;
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try {
        resolve(Buffer.concat(chunks).toString('utf8'));
      } catch {
        resolve('');
      }
    };
    timer = setTimeout(finish, 5000);
    timer.unref?.();
    try {
      stream.on('data', (chunk: unknown) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk ?? ''));
        bytes += buf.length;
        if (bytes <= maxBytes) {
          chunks.push(buf);
        } else {
          // Over budget — stop buffering, keep what we have.
          finish();
        }
      });
      stream.on('end', () => {
        clearTimeout(timer);
        finish();
      });
      stream.on('error', () => {
        clearTimeout(timer);
        finish();
      });
    } catch {
      clearTimeout(timer);
      finish();
    }
  });
}

/** Extracts a human-readable message from an upstream error body. */
function extractUpstreamMessage(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const candidates = [
      parsed['detail'],
      parsed['title'],
      parsed['message'],
      parsed['error'],
    ];
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate.trim()) {
        return candidate.trim().slice(0, 200);
      }
    }
  } catch {
    // Not JSON — fall through to plain-text handling.
  }
  // Strip HTML tags from error pages; truncate long bodies.
  const plain = trimmed.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  return plain ? plain.slice(0, 200) : null;
}

/**
 * Sends a normalized upstream failure. Preserves 4xx statuses (so callers can
 * distinguish "not found" from "server down") and maps 5xx to 502. The message
 * always carries the upstream status so toasts and bug reports identify the
 * failing hop without guessing.
 */
async function sendUpstreamError(
  res: Response,
  upstreamStatus: number,
  data: unknown,
  fallback: string
): Promise<Response> {
  const text = await readUpstreamErrorText(data);
  destroyStream(data);
  const detail = extractUpstreamMessage(text);
  const mappedStatus = upstreamStatus >= 500 ? 502 : upstreamStatus;
  const error = detail ? `${fallback} (Jellyfin ${upstreamStatus}): ${detail}` : `${fallback} (Jellyfin ${upstreamStatus})`;
  return sendError(res, mappedStatus, error.slice(0, 300), ErrorCode.UPSTREAM_BAD_GATEWAY);
}

// ALL /api/proxy/:path(.*)?
const PROXY_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
// Pre-parse auth gate: raw() would buffer up to 10mb before the handler
// runs, so reject callers whose session doesn't validate FIRST — checking
// cookie presence alone let any `Cookie: siren-session=x` force 10 MiB of
// unauthenticated buffering. getSession also prunes expired rows here.
function proxyPreAuth(req: Request, res: Response, next: NextFunction): void {
  const sessionId = parseCookies(req.headers.cookie)[SESSION_COOKIE_NAME];
  const session = sessionId ? getSession(sessionId) : null;
  if (!session) {
    sendError(res, 401, 'Not authenticated', ErrorCode.NOT_AUTHENTICATED);
    return;
  }
  next();
}
router.all(
  '/proxy/:path(.*)?',
  proxyPreAuth,
  raw({ type: '*/*', limit: '10mb' }),
  async (req: Request, res: Response) => {
  if (!PROXY_METHODS.has(req.method)) {
    return sendError(res, 405, 'Method not allowed', ErrorCode.METHOD_NOT_ALLOWED);
  }
  // Resolve auth from the server-side session cookie ONLY. Never from query
  // params — that would leak the Jellyfin token into URLs, browser history,
  // and access logs.
  const cookies = parseCookies(req.headers.cookie);
  const sessionId = cookies[SESSION_COOKIE_NAME];
  const session = sessionId ? getSession(sessionId) : null;

  if (!session) {
    return sendError(res, 401, 'Not authenticated', ErrorCode.NOT_AUTHENTICATED);
  }

  const { serverUrl, token, deviceId } = session;

  // Extract target path
  const rawPath = req.params.path;
  const pathStr = Array.isArray(rawPath) ? rawPath.join('/') : (rawPath || '');
  const targetPath = pathStr.replace(/^\//, '');

  if (!targetPath) {
    return sendError(res, 404, 'Not found', ErrorCode.NOT_FOUND);
  }

  const validatedUrl = validateServerUrl(serverUrl);
  if (!validatedUrl) {
    return sendError(res, 403, 'Forbidden: invalid or blocked server URL', ErrorCode.FORBIDDEN);
  }
  // Re-check DNS on every request: a name that resolved clean at login can
  // later rebind to a link-local/metadata address.
  if (await resolvesToBlockedAddress(validatedUrl.hostname)) {
    return sendError(res, 403, 'Forbidden: invalid or blocked server URL', ErrorCode.FORBIDDEN);
  }
  const serverBasePath = validatedUrl.pathname.replace(/\/$/, '');

  // Build target URL safely, preserving any base path of the server URL.
  // new URL(path, base) treats the base's final segment as a file, so a
  // server at https://host/jellyfin must resolve to https://host/jellyfin/Items/...
  // An invalid absolute-URL targetPath (e.g. "http://[") throws here —
  // catch it: this is an async handler under Express 4, so an uncaught
  // throw is an unhandled rejection that kills the whole process.
  const baseUrl = validatedUrl.toString().replace(/\/$/, '') + '/';
  let targetUrl: URL;
  try {
    targetUrl = new URL(targetPath, baseUrl);
  } catch {
    return sendError(res, 403, 'Forbidden: invalid request path', ErrorCode.FORBIDDEN);
  }
  // Pin the initial target to the Jellyfin origin: an absolute-URL targetPath
  // (https://evil/x, //evil/x) would otherwise discard baseUrl per WHATWG
  // and exfiltrate the Jellyfin token to an attacker host. Same check as
  // redirects below. Also reject embedded credentials in the resolved URL.
  // Allow http→https upgrades on the same host:port (common Jellyfin setup),
  // never https→http downgrades.
  if (!isSameOriginOrUpgrade(validatedUrl, targetUrl)) {
    return sendError(res, 403, 'Forbidden: invalid request path', ErrorCode.FORBIDDEN);
  }
  if (targetUrl.username || targetUrl.password) {
    return sendError(res, 403, 'Forbidden: invalid request path', ErrorCode.FORBIDDEN);
  }
  // Prevent subpath escape (e.g. ../x escaping a /jellyfin base).
  if (serverBasePath && !targetUrl.pathname.startsWith(serverBasePath + '/') && targetUrl.pathname !== serverBasePath) {
    return sendError(res, 403, 'Forbidden: invalid request path', ErrorCode.FORBIDDEN);
  }

  // Sanitize query params: strip any proxy-specific or legacy-auth params
  // before forwarding. Never forward a token via query — auth travels in the
  // Authorization header only (query tokens leak into logs/history). Also
  // strip ApiKey/api_key defensively so a stray param can't cause a
  // dual-auth 401 on Jellyfin 12+. Case-insensitive: URLSearchParams.delete
  // is case-sensitive, so normalize first.
  // Parse the raw query string, not req.query: Express's qs parsing
  // collapses repeated params (comma-joining) and turns bracketed keys
  // into nested objects that would serialize as "[object Object]".
  const rawQuery = req.originalUrl.includes('?')
    ? req.originalUrl.slice(req.originalUrl.indexOf('?') + 1)
    : '';
  const rawParams = new URLSearchParams(rawQuery);
  // Boundary-aware so legit params that merely contain a credential-ish
  // substring (tokenCount, …) survive, while tokenId/access_token/apiKeyId
  // style names are still stripped.
  const STRIP_PARAM_RE = /api[_-]?key|access[_-]?token|token[_-]?id|(^|[_-])token([_-]|$)|authorization|x-server-url/i;
  const params = new URLSearchParams();
  for (const [key, value] of rawParams) {
    if (STRIP_PARAM_RE.test(key)) continue;
    params.append(key, value);
  }
  targetUrl.search = params.toString();

  // Follow upstream redirects manually (bounded), re-validating every hop with
  // the same SSRF/self-loop checks so a redirect can never escape to a blocked
  // target. Redirects are pinned to the Jellyfin server origin: a compromised
  // server or MITM must not be able to bounce the proxy to an arbitrary
  // LAN/loopback host. Previously maxRedirects: 0 turned any 3xx (subpath base URL, http→https
  // upgrade, trailing-slash normalization) into a bodiless error response,
  // which broke every <img> and JSON call for such setups.
  const MAX_REDIRECTS = 5;
  const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
  // Abort if upstream doesn't produce response headers within this window —
  // a hung Jellyfin connection would otherwise hold the socket forever. The
  // timer is cleared once headers arrive so long audio streams are untouched.
  const HEADER_TIMEOUT_MS = 20000;
  let currentUrl: URL = targetUrl;
  let response: AxiosResponse | null = null;
  // Redirect method rewriting (RFC 9110 §15.4): 303 always becomes GET
  // (except HEAD), 301/302 turn POST into GET; 307/308 preserve method and
  // body. Replaying a POST body across a 302 could duplicate a
  // non-idempotent Jellyfin operation (create playlist, favorite toggle).
  let hopMethod = req.method;
  // Actual bytes only: raw() leaves req.body as {} for bodyless requests,
  // and forwarding that {} would synthesize a "{}" JSON body + Content-Type
  // on empty POST/PUT/DELETE/OPTIONS upstream.
  let hopHasBody = Buffer.isBuffer(req.body) && req.body.length > 0;

  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const controller = new AbortController();
      const headerTimer = setTimeout(() => controller.abort(), HEADER_TIMEOUT_MS);
      // Client disconnect before headers arrive aborts this hop instead of
      // letting the redirect loop run on (bounded by the header timer, but
      // up to 6 hops deep). Removed once headers land — aborting then
      // would kill the response body mid-stream.
      const abortOnClose = () => controller.abort();
      res.once('close', abortOnClose);
      let hopResponse: AxiosResponse;
      try {
        hopResponse = await axios({
          method: hopMethod,
          url: currentUrl.toString(),
          responseType: 'stream',
          validateStatus: () => true,
          maxRedirects: 0,
          // Preserve raw bytes so forwarded Content-Length/Content-Encoding
          // stay consistent with the actual body.
          decompress: false,
          signal: controller.signal,
          headers: {
            'Authorization': buildAuthorizationHeader(deviceId, token),
            // Some browsers (including current Chromium builds on LAN HTTP)
            // fail to decode Brotli-compressed proxy responses with
            // ERR_CONTENT_DECODING_FAILED. Ask Jellyfin for plain bytes; the
            // proxy forwards them unchanged.
            'Accept-Encoding': 'identity',
            // Content-Type only when a body will actually be sent (same
            // condition as `data` below): after a 301/302/303 rewrite to GET
            // there is no body, and a stale Content-Type is sloppy (strict
            // upstreams may reject a bodiless typed request). The explicit
            // `false` also suppresses axios's own synthesized default
            // (application/x-www-form-urlencoded on empty POSTs).
            ...(req.headers['content-type'] && hopHasBody && hopMethod !== 'GET' && hopMethod !== 'HEAD'
              ? { 'Content-Type': req.headers['content-type'] }
              : { 'Content-Type': false }),
            ...(req.headers['range'] ? { 'Range': req.headers['range'] } : {}),
            ...(req.headers['if-none-match'] ? { 'If-None-Match': req.headers['if-none-match'] } : {}),
            ...(req.headers['if-modified-since'] ? { 'If-Modified-Since': req.headers['if-modified-since'] } : {}),
            ...(req.headers['if-range'] ? { 'If-Range': req.headers['if-range'] } : {}),
          },
          // GET/HEAD bodies are never forwarded (pre-L1 behavior): no client
          // caller sends them, and strict upstreams can RST on unread bodies.
          data: hopHasBody && hopMethod !== 'GET' && hopMethod !== 'HEAD' ? req.body : undefined,
        });
      } finally {
        // Headers received (or the attempt failed) — never abort mid-stream.
        clearTimeout(headerTimer);
        res.removeListener('close', abortOnClose);
      }
      response = hopResponse;

      const status = hopResponse.status;
      const location = hopResponse.headers.location;
      // Only true redirect statuses are followed: a 304 (or other 3xx) that
      // happens to carry a Location header is a terminal response, not a
      // redirect — following it would lose conditional-revalidation semantics.
      const isRedirect = REDIRECT_STATUS.has(status) && !!location;

      if (!isRedirect) {
        if (REDIRECT_STATUS.has(status)) {
          // Redirect status WITHOUT a Location: nothing valid to follow or
          // relay (relaying would forward a bodiless 3xx with no Location
          // header — our forwarded headers exclude it — and break clients).
          destroyStream(hopResponse.data);
          return sendError(res, 502, 'Bad gateway: upstream redirect without a location', ErrorCode.UPSTREAM_BAD_GATEWAY);
        }
        break;
      }

      // Redirect: discard the empty body, validate the next hop, and retry.
      // Pinned to the Jellyfin origin so a 302 cannot bounce to arbitrary hosts.
      destroyStream(hopResponse.data);
      let nextUrl: URL | null = null;
      try {
        nextUrl = new URL(location as string, currentUrl);
      } catch {
        nextUrl = null;
      }
      const validatedNext = nextUrl ? validateServerUrl(nextUrl.toString()) : null;
      if (!validatedNext) {
        return sendError(res, 502, 'Bad gateway: upstream redirect target blocked', ErrorCode.UPSTREAM_BAD_GATEWAY);
      }
      if (!isSameOriginOrUpgrade(validatedUrl, validatedNext)) {
        return sendError(res, 502, 'Bad gateway: upstream redirect target blocked', ErrorCode.UPSTREAM_BAD_GATEWAY);
      }
      if (serverBasePath && !validatedNext.pathname.startsWith(serverBasePath + '/') && validatedNext.pathname !== serverBasePath) {
        return sendError(res, 502, 'Bad gateway: upstream redirect target blocked', ErrorCode.UPSTREAM_BAD_GATEWAY);
      }
      // Re-run the DNS blocked-address check per hop (uncached: redirects
      // are rare): the upstream controls inter-hop timing (up to the 20s
      // header timeout each), so a name clean at request start can flip to
      // a link-local/metadata address by the time a later hop connects.
      // Without this, hops after the first bypass the rebinding check
      // indefinitely.
      if (await resolvesToBlockedAddress(validatedNext.hostname, false)) {
        return sendError(res, 502, 'Bad gateway: upstream redirect target blocked', ErrorCode.UPSTREAM_BAD_GATEWAY);
      }
      if (status === 303 && hopMethod !== 'HEAD') {
        hopMethod = 'GET';
        hopHasBody = false;
      } else if ((status === 301 || status === 302) && hopMethod === 'POST') {
        hopMethod = 'GET';
        hopHasBody = false;
      }
      currentUrl = validatedNext;
    }
    // Still redirecting after MAX_REDIRECTS+1 fetches — don't relay a bodiless 3xx.
    // Only true redirect statuses (with Location) count as exhausted: a
    // terminal 304/204-style 3xx (e.g. conditional-request revalidation of
    // proxied images/media) must be relayed as-is below, not 502'd.
    if (response && REDIRECT_STATUS.has(response.status) && response.headers.location) {
      destroyStream(response.data);
      return sendError(res, 502, 'Bad gateway: too many redirects', ErrorCode.UPSTREAM_BAD_GATEWAY);
    }
  } catch (error) {
    if (res.headersSent || res.writableEnded) return;
    // Client disconnected mid-hop (our abort-on-close fired): nothing
    // sensible left to send — writing would throw/destroy downstream.
    if (res.destroyed) return;
    const axiosError = error as AxiosError;
    if (
      axiosError.code === 'ERR_CANCELED' ||
      axiosError.code === 'ECONNABORTED'
    ) {
      // Header timeout fired — upstream accepted the connection but never
      // responded.
      return sendError(res, 504, 'Bad gateway: Jellyfin server timed out', ErrorCode.UPSTREAM_TIMEOUT);
    }
    if (axiosError.response) {
      // Forward error status and body. Nearly unreachable with
      // validateStatus: () => true (HTTP errors don't throw), but guard
      // the pipe the same way as the main path: source errors and client
      // disconnects must destroy the upstream stream, not leak it.
      res.status(axiosError.response.status);
      if (axiosError.response.data && typeof (axiosError.response.data as { pipe?: unknown }).pipe === 'function') {
        const data = axiosError.response.data as NodeJS.ReadableStream;
        data.on('error', () => {
          destroyStream(data);
          if (!res.writableEnded) res.destroy();
        });
        res.on('close', () => destroyStream(data));
        data.pipe(res);
      } else {
        res.json({ error: `Upstream error: ${axiosError.response.status}` });
      }
      return;
    }
    return sendError(res, 502, 'Bad gateway: could not reach Jellyfin server', ErrorCode.UPSTREAM_UNREACHABLE);
  }

  if (!response) {
    return sendError(res, 502, 'Bad gateway: could not reach Jellyfin server', ErrorCode.UPSTREAM_UNREACHABLE);
  }

  // Defensive: axios stream mode always yields a stream here, but the
  // `.on`/`.pipe` tail below runs outside the redirect try — a non-stream
  // payload would throw synchronously out of this async handler and kill
  // the standalone process. Fail as a clean 502 instead.
  if (!response.data || typeof (response.data as { on?: unknown }).on !== 'function') {
    destroyStream(response.data);
    return sendError(res, 502, 'Bad gateway: unexpected upstream response', ErrorCode.UPSTREAM_BAD_RESPONSE);
  }

  // Reserve bare 401 for "no/invalid Siren session" (handled above). An
  // upstream Jellyfin 401 (revoked token, password change) maps to a coded
  // 502 so the client can force re-login without tripping the generic
  // 401 → logout path used for Siren sessions. Upstream 403 (denied
  // library/item) is a permission failure, not an auth failure — it stays a
  // visible error and must not force logout, since re-login would not fix it.
  if (response.status === 401) {
    destroyStream(response.data);
    return sendError(res, 502, 'Jellyfin rejected the request — please log in again', ErrorCode.UPSTREAM_UNAUTHORIZED);
  }
  if (response.status === 403) {
    destroyStream(response.data);
    return sendError(res, 502, 'Jellyfin denied access to this item or library', ErrorCode.UPSTREAM_FORBIDDEN);
  }

  // Normalize remaining upstream failures (>=400) to Siren's {error, code}
  // shape instead of relaying raw HTML/ProblemDetails bodies the client's
  // error describer can't parse (which degraded to a generic toast).
  if (response.status >= 400) {
    return sendUpstreamError(res, response.status, response.data, 'Jellyfin request failed');
  }

  // Forward status
  res.status(response.status);

  // Forward key headers
  const headersToForward = [
    'content-type',
    'content-length',
    'content-range',
    'accept-ranges',
    'cache-control',
    'etag',
    'last-modified',
    'expires',
    'content-disposition',
    'content-encoding',
    // Forwarded so the Vary merge below can preserve upstream values
    // (e.g. Vary: Accept-Encoding) alongside Range/Cookie.
    'vary',
  ];

  for (const header of headersToForward) {
    const value = response.headers[header];
    if (value !== undefined) {
      res.setHeader(header, value as string);
    }
  }

  // Accept-Ranges is forwarded from upstream verbatim (see headersToForward)
  // and deliberately NOT injected when absent: direct-played files get it
  // truthfully from Jellyfin's static handler, but transcoded output is a
  // live pipe that ignores Range requests — advertising bytes support there
  // makes the player issue ranged seeks that restart the stream from zero.

  // Cache images for 24 hours (browser-only: auth is cookie-based, so a
  // shared cache must not serve one user's art to another). Force private
  // even if upstream sends public — Vary: Cookie backstops compliant caches
  // but the combination is contradictory.
  if (/^Items\/[^/]+\/Images\//.test(targetPath)) {
    res.setHeader('Cache-Control', 'private, max-age=86400');
  }
  // Authenticated responses vary on Cookie so shared caches don't mix users.
  const varyValues = new Set(
    String(res.getHeader('vary') || '')
      .split(',')
      .map((v) => v.trim().toLowerCase())
      .filter(Boolean)
  );
  varyValues.add('range');
  varyValues.add('cookie');
  // Title-case Vary members for readability; values are case-insensitive.
  const varyOut = [...varyValues].map((v) => (v === 'cookie' ? 'Cookie' : v === 'range' ? 'Range' : v));
  res.setHeader('Vary', varyOut.join(', '));

  // Stream with explicit error handling. If the renderer navigates away or
  // reloads mid-stream, `res` closes while the upstream pipe is active —
  // without these handlers the resulting EPIPE/aborted-stream errors surface
  // as uncaught exceptions (fatal in the Electron child process).
  response.data.on('error', () => {
    destroyStream(response?.data);
    if (!res.writableEnded) {
      res.destroy();
    }
  });
  res.on('close', () => {
    destroyStream(response?.data);
  });

  // Pipe the stream
  response.data.pipe(res);
});

export default router;