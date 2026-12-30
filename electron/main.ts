import {
  app,
  BrowserWindow,
  Menu,
  dialog,
  net,
  protocol,
  session,
  shell,
  utilityProcess,
  type UtilityProcess,
} from 'electron';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

// ---------------------------------------------------------------------------
// Siren desktop shell.
//
// Architecture:
//   - The Express server runs in a dedicated utilityProcess (crash isolation,
//     no main-thread contention) bound to 127.0.0.1 on an ephemeral port.
//   - The renderer loads the stable origin app://siren (registered below as
//     standard+secure). Every request is forwarded to the loopback server via
//     Node fetch with a per-launch token header that the server requires.
//   - A stable origin matters because localStorage is origin-scoped INCLUDING
//     the port — an ephemeral http://127.0.0.1:<port> origin would wipe the
//     user's settings, deviceId, and login state every launch. Cookies are
//     host-scoped only, so they'd survive — silently half-breaking the app.
//
// Dev mode (VITE_DEV_SERVER_URL set by scripts/dev.mjs):
//   - The server child binds fixed port 5176 (matches Vite's /api proxy).
//   - The window loads the Vite dev server directly so HMR works.
//
// CRITICAL: responses delivered through the app:// handler must never carry
// Origin-Agent-Cluster (helmet sets it by default; disabled in server/app.ts,
// and stripped defensively below). On a non-standard scheme it crashes the
// browser process when the renderer dispatches its next request.
// ---------------------------------------------------------------------------

const APP_SCHEME = 'app';
const APP_ORIGIN = 'app://siren';
const DEV_SERVER_URL = process.env.VITE_DEV_SERVER_URL || '';
// Never allow an ambient dev-server URL to flip a packaged build into dev
// mode: that would load remote code, disable the loopback token guard, and
// bind a fixed port instead of an ephemeral one.
const IS_DEV = !!DEV_SERVER_URL && !app.isPackaged;
if (DEV_SERVER_URL && app.isPackaged) {
  console.warn('[siren] Ignoring VITE_DEV_SERVER_URL in a packaged build');
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
    },
  },
]);

let mainWindow: BrowserWindow | null = null;
let serverProcess: UtilityProcess | null = null;
let serverPort: number | null = null;
let serverToken = '';
let quitting = false;
/** True once the initial server child is up and the app:// handler is
 * registered — only then may second-instance/activate create a window. */
let booted = false;

// Crash respawn backoff: doubles per consecutive failure, resets after 60s
// of healthy uptime. Bounded — after MAX_RESPAWN_ATTEMPTS we surface an
// error dialog instead of looping forever.
const MAX_RESPAWN_ATTEMPTS = 5;
let respawnAttempts = 0;
let healthySince = 0;
let respawnScheduled = false;
let respawnTimer: NodeJS.Timeout | null = null;

function scheduleRespawn(): void {
  if (quitting || respawnScheduled) return;

  if (respawnAttempts >= MAX_RESPAWN_ATTEMPTS) {
    console.error('[siren] Server failed to stay up — giving up.');
    dialog.showErrorBox(
      'Siren',
      'The Siren backend failed to start after several attempts.\nPlease restart the app.'
    );
    app.exit(1);
    return;
  }

  respawnScheduled = true;
  respawnAttempts += 1;
  const delay = Math.min(1000 * 2 ** Math.min(respawnAttempts - 1, 4), 16000);
  console.error(
    `[siren] Respawning server (attempt ${respawnAttempts}/${MAX_RESPAWN_ATTEMPTS}) in ${delay}ms`
  );
  respawnTimer = setTimeout(() => {
    respawnTimer = null;
    respawnScheduled = false;
    if (!quitting && !serverProcess) {
      startServerChild().catch((err) => {
        console.error(err.message);
        // A fork() throw produces no child, so no exit event will schedule
        // the next attempt; a pre-ready exit is handled by the exit listener.
        if (!quitting && !serverProcess) scheduleRespawn();
      });
    } else if (!quitting) {
      // Unreachable today (serverProcess is null throughout the backoff
      // window) — log rather than silently swallow the respawn so a future
      // call-graph change surfaces instead of degrading to permanent 502s.
      console.error('[siren] Respawn timer fired while a server child already exists — not forking a duplicate.');
    }
  }, delay);
}

function startServerChild(): Promise<number> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let readyReceived = false;
    const settleResolve = (port: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(port);
    };
    const settleReject = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };
    serverToken = crypto.randomBytes(24).toString('hex');
    if (!IS_DEV) {
      console.log('[siren] Loopback token enabled for Electron server');
    } else {
      console.warn('[siren] Dev mode: SIREN_TOKEN disabled, loopback API open to local processes');
    }
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_ENV: IS_DEV ? 'development' : 'production',
      SIREN_DATA_DIR: app.getPath('userData'),
      SIREN_LOG_FILE: path.join(app.getPath('userData'), 'logs', 'siren.log'),
      // Never inherit deployment-specific config from the launching shell.
      // A stray BASE_PATH would mount the API somewhere the client never
      // requests; a stray SIREN_PORT would replace the ephemeral port; a
      // stray SIREN_TOKEN would break dev (Vite's proxy cannot send it).
      SIREN_PORT: IS_DEV ? '5176' : '0',
    };
    delete env.BASE_PATH;
    delete env.VITE_BASE_PATH;
    // Strip every other deployment/launch-shell var the server must not
    // inherit: NODE_OPTIONS can inject --require preloads into the utility
    // child, and stray SIREN_*/TRUST_PROXY/PORT/HOST would silently
    // reconfigure auth, binding, or proxy trust. The vars the child needs
    // are set explicitly above/after this sweep.
    delete env.NODE_OPTIONS;
    delete env.TRUST_PROXY;
    delete env.PORT;
    delete env.HOST;
    for (const key of Object.keys(env)) {
      if (key.startsWith('SIREN_')) delete env[key];
    }
    env.SIREN_PORT = IS_DEV ? '5176' : '0';
    env.SIREN_DATA_DIR = app.getPath('userData');
    env.SIREN_LOG_FILE = path.join(app.getPath('userData'), 'logs', 'siren.log');
    if (IS_DEV) {
      // Dev skips the loopback token: the renderer talks to the server via
      // Vite's /api proxy, which can't know the per-launch token. Loopback
      // bind alone is acceptable protection for a dev session.
      delete env.SIREN_TOKEN;
    } else {
      env.SIREN_TOKEN = serverToken;
    }

    // Capture this attempt's child: handlers must never mutate the globals
    // (serverProcess/serverPort/healthySince) once a newer child has
    // replaced this one, or a slow-killed predecessor's late exit would
    // null the replacement's handles and schedule duplicate respawns.
    let child: UtilityProcess | null = null;
    const timer = setTimeout(() => {
      settleReject(new Error('[siren] Server process failed to report ready within 10s'));
      // Kill the stuck child; its exit handler schedules the next attempt.
      try {
        child?.kill();
      } catch {
        // already gone
      }
    }, 10000);

    try {
      child = utilityProcess.fork(path.join(__dirname, 'server.cjs'), [], {
        env,
        serviceName: 'siren-server',
      });
      serverProcess = child;
    } catch (err) {
      clearTimeout(timer);
      settleReject(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    (child as unknown as NodeJS.EventEmitter).on(
      'error',
      (type: string, location?: string, report?: string) => {
        settleReject(new Error(`[siren] Server process error (${type})${location ? ` at ${location}` : ''}${report ? `: ${report}` : ''}`));
        // Expedite the exit the respawn path depends on (Electron emits
        // exit after error, but there's no reason to wait for a wedged
        // child to decide to die).
        try {
          child?.kill();
        } catch {
          // already gone
        }
      }
    );

    child.on('message', (msg: { type?: string; port?: number }) => {
      if (serverProcess !== child) return; // stale child — a newer one owns the globals
      if (msg?.type === 'ready' && typeof msg.port === 'number') {
        readyReceived = true;
        serverPort = msg.port;
        healthySince = Date.now();
        // NOTE: respawnAttempts is intentionally NOT reset here. It resets
        // only after 60s of healthy uptime (exit handler, wasHealthy) —
        // resetting on every ready would make a ready-then-crash loop
        // run forever at a 1s delay, never reaching the give-up cap.
        settleResolve(msg.port);
      }
    });

    child.on('exit', (code) => {
      if (serverProcess !== child) return; // stale child — ignore entirely
      const wasHealthy = healthySince > 0 && Date.now() - healthySince > 60_000;
      serverPort = null;
      serverProcess = null;
      // Reset for the next attempt so hadReady/wasHealthy are per-child,
      // not cross-generational.
      healthySince = 0;

      // Fast exit before first ready: settle the boot promise so
      // app.whenReady doesn't hang forever with no window. Don't respawn
      // here — the initial-await catch shows the dialog and exits; respawn
      // is for post-ready crashes only. Per-attempt flag, not global.
      const hadReady = readyReceived;
      settleReject(new Error(`[siren] Server exited before ready (code ${code})`));

      if (quitting) return;
      if (!hadReady) {
        // A respawned child that dies before reporting ready has no awaiter
        // (the boot promise was settled above), so nothing else would retry.
        // Keep the backoff going; the initial boot is awaited by the app and
        // shows a dialog instead.
        if (respawnAttempts > 0) scheduleRespawn();
        return;
      }

      // Unexpected death — respawn with backoff so a transient crash
      // doesn't take the whole app down.
      if (wasHealthy) respawnAttempts = 0;
      console.error(`[siren] Server exited unexpectedly (code ${code})`);
      scheduleRespawn();
    });
  });
}

/**
 * Forwards an app:// request to the loopback server. Fully defensive: any
 * failure (including a malformed request URL) becomes a 502 rather than a
 * rejected protocol handler.
 *
 * Request headers are whitelisted: renderer headers like Origin: app://siren,
 * Referer, and sec-fetch-* describe the custom-scheme context and must not
 * leak into plain-http upstream requests.
 *
 * Response headers are sanitized: hop-by-hop headers and stale
 * content-length/content-encoding break the renderer's URLLoader, and
 * Origin-Agent-Cluster crashes it outright on non-standard schemes (see file
 * comment).
 */
async function forwardToServer(request: Request): Promise<Response> {
  try {
    return await doForward(request);
  } catch (err) {
    console.error('[siren] Forward failed:', err);
    return new Response(JSON.stringify({ error: 'Siren server unreachable' }), {
      status: 502,
      headers: { 'Content-Type': 'application/json' },
    });
  }
}

async function doForward(request: Request): Promise<Response> {
  // Snapshot the (port, token) pair up front: a respawn between reads
  // would otherwise pair the old port with the new token. Today no await
  // intervenes, but keep the invariant local and obvious.
  const port = serverPort;
  const token = serverToken;
  if (port === null) {
    return new Response(JSON.stringify({ error: 'Siren server is restarting' }), {
      status: 502,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const url = new URL(request.url);
  // Only serve our own origin through the loopback bridge. fetch('app://evil')
  // from a compromised renderer must not reach the token-guarded server.
  if (url.host !== 'siren') {
    return new Response(JSON.stringify({ error: 'Not found' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  const headers = new Headers();
  const FORWARD_REQUEST_HEADERS = [
    'accept',
    'accept-language',
    'content-type',
    'cookie',
    'range',
    'if-none-match',
    'if-modified-since',
    'if-range',
    'cache-control',
    'user-agent',
  ];
  for (const name of FORWARD_REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  headers.set('X-Siren-Token', token);

  const target = `http://127.0.0.1:${port}${url.pathname}${url.search}`;
  // `duplex` is required by undici-style fetch when streaming a request body;
  // it isn't in TS's RequestInit yet.
  const init = {
    method: request.method,
    headers,
    redirect: 'manual',
    // NOTE: no AbortSignal is forwarded — Electron's protocol handler
    // constructs the request without one (its signal never fires), so
    // renderer-abort propagation happens via response-body cancellation
    // instead (protocol.ts bridges res.body; renderer disconnect cancels
    // the pipe, the server's res-close handler tears down upstream).
    ...(request.method !== 'GET' && request.method !== 'HEAD'
      ? { body: request.body, duplex: 'half' }
      : {}),
  } as unknown as RequestInit;

  // The upstream leg MUST use net.fetch (Chromium's network stack), not
  // Node's undici fetch: an undici Response passed through the protocol
  // boundary does not deliver Set-Cookie to the session cookie jar, which
  // silently broke login (server set the cookie; renderer never stored it).
  // net.fetch Responses are native to this boundary — verified end-to-end.
  const upstream = await net.fetch(target, init);

  const STRIP_RESPONSE_HEADERS = new Set([
    'connection',
    'keep-alive',
    'transfer-encoding',
    'upgrade',
    'proxy-authenticate',
    'proxy-authorization',
    'proxy-connection',
    'te',
    'trailer',
    'content-encoding',
    'content-length',
    'origin-agent-cluster',
    // Copied explicitly below via getSetCookie() — forEach/set would collapse
    // multiple cookies into one value.
    'set-cookie',
  ]);
  const responseHeaders = new Headers();
  upstream.headers.forEach((value, key) => {
    if (!STRIP_RESPONSE_HEADERS.has(key.toLowerCase())) responseHeaders.set(key, value);
  });
  const getSetCookie =
    typeof upstream.headers.getSetCookie === 'function'
      ? () => upstream.headers.getSetCookie()
      : () => {
          // Older Electron: split the merged Set-Cookie manually.
          const raw = upstream.headers.get('set-cookie');
          return raw ? [raw] : [];
        };
  for (const cookie of getSetCookie()) {
    responseHeaders.append('set-cookie', cookie);
  }

  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders,
  });
}

/** Compares protocol + host (hostname:port) — custom schemes have opaque
 * WHATWG origins, so URL.origin comparison would wrongly return 'null'. */
function sameOrigin(a: string, b: string): boolean {
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    return ua.protocol === ub.protocol && ua.host === ub.host;
  } catch {
    return false;
  }
}

/** Opens an http(s) URL in the user's browser. Parses instead of relying on
 * a scheme prefix (embedded credentials like https://trusted@evil/ must not
 * leak through), strips credentials, and swallows OS-handler failures so a
 * broken default browser can't reject unhandled in the main process. */
function openExternal(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;
  parsed.username = '';
  parsed.password = '';
  shell.openExternal(parsed.href).catch(() => {});
}

function registerNavigationGuards(win: BrowserWindow): void {
  const allowedOrigin = IS_DEV ? DEV_SERVER_URL : APP_ORIGIN;

  const guardUrl = (url: string): boolean => {
    if (sameOrigin(url, allowedOrigin)) return true;
    return false;
  };

  // window.location = <external> navigates the app window away — intercept
  // and open externally instead. Same-origin navigation (e.g. the 401
  // interceptor's redirect to /login) passes through untouched. Compare
  // parsed hosts, NOT string prefixes (a startsWith check would admit
  // http://localhost:9999.evil.com).
  const handleExternal = (url: string): void => {
    openExternal(url);
  };
  win.webContents.on('will-navigate', (event, url) => {
    if (guardUrl(url)) return;
    event.preventDefault();
    handleExternal(url);
  });
  // Server redirects and iframe navigations bypass will-navigate.
  win.webContents.on('will-redirect', (event, url) => {
    if (guardUrl(url)) return;
    event.preventDefault();
    handleExternal(url);
  });
  // Frame navigations (iframes) bypass will-navigate on some versions.
  // Electron 43 types this as details-only (no positional url arg).
  (win.webContents as unknown as NodeJS.EventEmitter).on(
    'will-frame-navigate',
    (details: { url: string; isMainFrame?: boolean; preventDefault: () => void }) => {
      // Main-frame navigations are owned by will-navigate above; handling
      // them here too would open the external URL twice.
      if (details.isMainFrame) return;
      if (guardUrl(details.url)) return;
      details.preventDefault();
      handleExternal(details.url);
    }
  );

  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternal(url);
    return { action: 'deny' };
  });
}

/** F12 / Ctrl+Shift+I toggle DevTools. The application menu is removed
 * everywhere, which also removes its accelerator table, so dev builds need
 * this explicit handler. */
function registerDevtoolsShortcut(win: BrowserWindow): void {
  win.webContents.on('before-input-event', (_event, input) => {
    if (input.type !== 'keyDown') return;
    const isF12 = input.key === 'F12';
    const isCtrlShiftI = input.control && input.shift && input.key.toLowerCase() === 'i';
    if (isF12 || isCtrlShiftI) {
      win.webContents.toggleDevTools();
    }
  });
}

function createWindow(): void {
  // The app's own TopBar is the window header — no native title bar
  // (titleBarStyle below). Windows/Linux also drop the menu entirely:
  // Chromium handles editing keys internally there. macOS draws editing
  // accelerators (Cmd+C/V/X/A/Q) from the application menu, so nulling it
  // breaks paste into our own login form — darwin gets a minimal
  // role-based menu instead.
  if (process.platform === 'darwin') {
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }])
    );
  } else {
    Menu.setApplicationMenu(null);
  }

  const isMac = process.platform === 'darwin';

  // Dev runs get the Siren taskbar/window icon from buildResources. Packaged
  // builds embed the icon in the executable automatically, so no path needed.
  const devIconPath = path.join(__dirname, '..', 'packaging', 'icon.png');

  // Hidden title bar: the renderer's TopBar becomes the window header. On
  // Windows/Linux the native min/max/close buttons are drawn by the OS as an
  // overlay themed to the app; macOS uses floating traffic lights.
  const titleBarOptions = isMac
    ? { titleBarStyle: 'hiddenInset' as const }
    : {
        titleBarStyle: 'hidden' as const,
        titleBarOverlay: {
          color: '#121212',
          symbolColor: '#e4e4e7',
          height: 36,
        },
      };

  const win = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 940,
    minHeight: 600,
    backgroundColor: '#121212',
    title: 'Siren',
    show: false,
    ...(fs.existsSync(devIconPath) ? { icon: devIconPath } : {}),
    ...titleBarOptions,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // Electron 43 defaults are already the secure values; pin them so a
      // future default change can't silently loosen the shell.
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
  });

  mainWindow = win;

  if (IS_DEV) {
    registerDevtoolsShortcut(win);
  }

  // Identity-checked: a stale window's handlers must never null/show a
  // replacement window (only one window exists today, but keep it sound).
  win.once('ready-to-show', () => {
    if (mainWindow === win) win.show();
  });
  registerNavigationGuards(win);
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
  });

  const target = IS_DEV ? DEV_SERVER_URL : `${APP_ORIGIN}/`;
  loadWithRetry(win, target);
}

/** An unhandled loadURL rejection would crash the main process (Node's
 * default unhandled-rejection behavior), so failures are caught: one retry,
 * then a visible error instead of a silent death. */
async function loadWithRetry(win: BrowserWindow, url: string): Promise<void> {
  if (!IS_DEV) {
    // Window (re)created while the server child is in respawn backoff:
    // loading immediately would render the bridge's synthetic 502 body
    // and stay stale after the server recovers. Wait (bounded) for the
    // replacement child to report ready first. Initial boot is unaffected
    // (serverPort is set before the first createWindow).
    // No deadline: the give-up path in scheduleRespawn (dialog + exit) is
    // the terminal UX for a permanently dead server, and it is driven by
    // child exit events, not by this poll. Any finite deadline can be
    // outrun by slow kill-exit latency across attempts, which would strand
    // an invisible, never-loaded window (show:false, ready-to-show never
    // fires) with no recovery path. Poll until ready, quitting, or destroyed.
    while (serverPort === null && !quitting && !win.isDestroyed()) {
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    if (quitting || win.isDestroyed()) return;
  }
  try {
    await win.loadURL(url);
    return;
  } catch {
    // First attempt failed (e.g. backend still settling) — retry once.
  }
  await new Promise((resolve) => setTimeout(resolve, 1500));
  if (!win.isDestroyed()) {
    try {
      await win.loadURL(url);
    } catch (err) {
      // Re-check at dialog time: the window may have been destroyed (or
      // quit requested) while the retry was in flight.
      if (!quitting && !win.isDestroyed()) {
        dialog.showErrorBox('Siren', `Failed to load the app UI:\n${String(err)}`);
      }
    }
  }
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    } else if (booted) {
      // macOS windowless-resident state (window closed, app running):
      // relaunching must recreate the window, not silently do nothing.
      createWindow();
    }
  });

  app.whenReady().then(async () => {
    // Deny every permission request by default. Electron auto-approves
    // permission requests when no handler is installed, so a compromised
    // renderer would silently get media/clipboard-read/geolocation/etc.
    // The client uses none of these APIs (no getUserMedia, Notification,
    // or clipboard permission APIs), so deny-all breaks nothing.
    session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => {
      callback(false);
    });
    session.defaultSession.setPermissionCheckHandler(() => false);
    try {
      await startServerChild();
    } catch (err) {
      // Initial boot failed. Mark quitting so the exit handler doesn't
      // schedule a respawn race, tell the user, and bail out cleanly.
      quitting = true;
      console.error(err);
      dialog.showErrorBox(
        'Siren',
        'The Siren backend failed to start.\nPlease restart the app.'
      );
      app.exit(1);
      return;
    }
    protocol.handle(APP_SCHEME, forwardToServer);
    booted = true;
    createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  // macOS convention: closing the last window leaves the app resident;
  // the 'activate' handler above recreates the window on dock click.
  // (Quitting on close there made that handler unreachable dead code.)
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  // Graceful shutdown: give the server child time to flush sessions and
  // close cleanly before we exit. Force-exits after 3s in case it hangs.
  app.on('before-quit', (event) => {
    quitting = true;
    if (respawnTimer) {
      clearTimeout(respawnTimer);
      respawnTimer = null;
      respawnScheduled = false;
    }
    if (!serverProcess) return;
    event.preventDefault();
    try {
      serverProcess.postMessage({ type: 'quit' });
    } catch {
      try {
        serverProcess?.kill();
      } catch {
        // already gone
      }
      app.exit(0);
      return;
    }
    const forceExit = setTimeout(() => {
      // Hung child: kill it before exiting so no orphan loopback server
      // survives the app (app.exit alone leaves the utility process behind).
      try {
        serverProcess?.kill();
      } catch {
        // already gone
      }
      app.exit(0);
    }, 3000);
    serverProcess.once('exit', () => {
      clearTimeout(forceExit);
      app.quit();
    });
  });
}
