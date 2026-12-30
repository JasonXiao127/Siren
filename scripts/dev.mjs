// Development orchestrator.
//
//  1. Bundles electron/main.ts and server/src/child.ts with esbuild (watch)
//  2. Starts the Vite dev server (client workspace, port 5177, strictPort)
//  3. Once Vite responds, launches Electron with VITE_DEV_SERVER_URL set
//     - the embedded server child binds fixed port 5176 (Vite's /api proxy
//       target) in dev.
//  4. Restarts Electron whenever either bundle rebuilds
//  5. Tears everything down on Ctrl+C

import { context } from 'esbuild';
import { createRequire } from 'module';
import { spawn } from 'child_process';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';

const require = createRequire(import.meta.url);
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const electronBinary = require('electron'); // path to the electron executable
const { version: appVersion } = require('../package.json');

const VITE_PORT = 5177;
const DEV_SERVER_URL = `http://localhost:${VITE_PORT}`;

const children = new Set();
let shuttingDown = false;
let electronProc = null;
let restarting = false;
// Increments for every Electron launch. A stale process's exit handler must
// not shut down a session that has already been replaced by a newer launch.
let electronGeneration = 0;

function log(prefix, message) {
  console.log(`[${prefix}] ${message}`);
}

function spawnChild(command, args, options = {}) {
  const child = spawn(command, args, {
    cwd: rootDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    // POSIX: make the child a process-group leader so teardown can signal
    // npm -> node/vite (and Electron -> utilityProcess) grandchildren too.
    detached: process.platform !== 'win32',
    ...options,
  });
  children.add(child);
  child.on('exit', (code) => children.delete(child));
  // A spawn ENOENT emits 'error' (not 'exit'); without a listener it crashes
  // the orchestrator with a stack. Shut down cleanly instead.
  child.on('error', (err) => {
    children.delete(child);
    if (!shuttingDown) {
      log('dev', `Failed to spawn ${command}: ${err.message} — shutting down`);
      shutdown(1);
    }
  });
  return child;
}

function pipeStdio(child, prefix) {
  const tag = (buf) =>
    buf
      .toString()
      .split('\n')
      .filter(Boolean)
      .forEach((line) => log(prefix, line));
  child.stdout.on('data', tag);
  child.stderr.on('data', tag);
}

function waitForUrl(url, timeoutMs = 30000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    // Settle-once: an 'error' racing a successful response must not spawn
    // a zombie poller that keeps scheduling attempts after resolve.
    let settled = false;
    const succeed = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const attempt = () => {
      if (settled || shuttingDown) return;
      const req = http.get(url, (res) => {
        res.resume();
        const ok = !!res.statusCode && res.statusCode >= 200 && res.statusCode < 400;
        if (ok) {
          succeed();
        } else if (Date.now() - started > timeoutMs) {
          fail(new Error(`Timed out waiting for ${url} (last status ${res.statusCode})`));
        } else {
          setTimeout(attempt, 400);
        }
      });
      // A stalled socket (accepted but never answered) must not hang the
      // orchestrator before Electron starts.
      req.setTimeout(5000, () => req.destroy(new Error('socket timeout')));
      req.on('error', () => {
        if (settled) return;
        if (Date.now() - started > timeoutMs) {
          fail(new Error(`Timed out waiting for ${url}`));
        } else {
          setTimeout(attempt, 400);
        }
      });
    };
    attempt();
  });
}

const commonBuild = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  // Anchor entry/outfile resolution to the repo root, not the caller's CWD
  // (same fix as build-electron.mjs): `node /abs/scripts/dev.mjs` from a
  // subdirectory otherwise fails to find the entry points.
  absWorkingDir: rootDir,
  external: ['electron'],
  // Single source of truth for the version reported to Jellyfin.
  define: { 'process.env.SIREN_APP_VERSION': JSON.stringify(appVersion) },
  sourcemap: true,
  logLevel: 'silent',
};

let onRebuildCallback = () => {};
const rebuildPlugin = {
  name: 'restart-electron',
  setup(build) {
    build.onEnd((result) => {
      // logLevel is 'silent', so surface watch-mode failures here: without
      // this an edit that breaks the bundle silently leaves stale Electron
      // running and looks like the edit went live.
      for (const problem of [...result.errors, ...result.warnings]) {
        const loc = problem.location
          ? `${problem.location.file}:${problem.location.line}:${problem.location.column}: `
          : '';
        log('esbuild', `${loc}${problem.text}`);
      }
      if (result.errors.length === 0) onRebuildCallback();
    });
  },
};

async function startElectron() {
  if (shuttingDown) return;
  const generation = ++electronGeneration;
  const proc = spawnChild(electronBinary, ['.'], {
    env: { ...process.env, VITE_DEV_SERVER_URL: DEV_SERVER_URL, NODE_ENV: 'development' },
  });
  electronProc = proc;
  pipeStdio(proc, 'electron');
  proc.on('exit', (code) => {
    // Only clear the current reference; a stale process must not null out a
    // newer one that has already replaced it.
    if (electronProc === proc) electronProc = null;
    if (generation !== electronGeneration) return; // superseded by a restart
    // User closed the window — treat as "dev session over".
    if (!restarting && !shuttingDown) {
      log('dev', `Electron exited (code ${code}) — shutting down`);
      shutdown(0);
    }
  });
  log('dev', 'Electron started');
}

async function main() {
  // 1. Initial builds (must exist before Electron forks the server child).
  const mainCtx = await context({
    ...commonBuild,
    entryPoints: ['electron/main.ts'],
    outfile: 'dist-electron/main.cjs',
    plugins: [rebuildPlugin],
  });
  const serverCtx = await context({
    ...commonBuild,
    entryPoints: ['server/src/child.ts'],
    outfile: 'dist-electron/server.cjs',
    plugins: [rebuildPlugin],
  });
  await mainCtx.rebuild();
  await serverCtx.rebuild();
  await Promise.all([mainCtx.watch(), serverCtx.watch()]);
  log('esbuild', 'watching electron/main.ts + server/src/child.ts');

  // Debounced Electron restart on rebuild. A rebuild that lands while a
  // restart is already in flight must not be dropped (the old code returned
  // early on `!electronProc`, silently losing the edit): coalesce it into
  // one follow-up restart.
  let restartTimer = null;
  let restartInFlight = false;
  let restartPending = false;
  async function restartElectron() {
    if (shuttingDown) return;
    if (restartInFlight) {
      restartPending = true;
      return;
    }
    restartInFlight = true;
    try {
      do {
        restartPending = false;
        restarting = true;
        log('dev', 'Bundle changed — restarting Electron');
        const proc = electronProc;
        if (proc) {
          // Invalidate this process's exit handler before killing it so a slow
          // shutdown cannot tear down the replacement started below.
          electronGeneration += 1;
          electronProc = null;
          killTree(proc);
          await new Promise((resolve) => {
            if (proc.exitCode !== null) return resolve();
            proc.once('exit', resolve);
            // Electron's own graceful quit allows up to 3s for the server
            // child to flush; if it hasn't exited by then, SIGKILL the tree
            // so the replacement doesn't hit the single-instance lock (or a
            // still-held port 5176) while the predecessor lives on.
            setTimeout(async () => {
              const killer = killTree(proc, 'SIGKILL');
              // Windows: taskkill is async — await its delivery (bounded)
              // so the replacement doesn't race the predecessor's
              // single-instance lock / port 5176. POSIX kill is sync.
              if (killer) {
                await Promise.race([
                  new Promise((done) => killer.once('exit', done)),
                  new Promise((done) => setTimeout(done, 2000)),
                ]);
              }
              resolve();
            }, 3500);
          });
        }
        restarting = false;
        if (!shuttingDown) startElectron();
      } while (restartPending && !shuttingDown);
    } finally {
      restarting = false;
      restartInFlight = false;
    }
  }
  onRebuildCallback = () => {
    if (shuttingDown) return;
    if (restartInFlight) {
      restartPending = true;
      return;
    }
    if (!electronProc) return;
    clearTimeout(restartTimer);
    restartTimer = setTimeout(() => void restartElectron(), 300);
  };

  // 2. Vite dev server. Spawned via cmd /c on Windows: avoids the DEP0190
  // deprecation (args + shell:true) while still resolving npm.cmd.
  const npmArgs =
    process.platform === 'win32'
      ? ['/c', 'npm', 'run', 'dev', '--workspace=@siren/client']
      : ['run', 'dev', '--workspace=@siren/client'];
  const vite = spawnChild(
    process.platform === 'win32' ? 'cmd.exe' : 'npm',
    npmArgs
  );
  pipeStdio(vite, 'vite');
  vite.on('exit', (code) => {
    if (!shuttingDown) {
      log('dev', `Vite exited unexpectedly (code ${code}) — shutting down`);
      shutdown(1);
    }
  });

  // 3. Wait for Vite, then launch Electron.
  await waitForUrl(DEV_SERVER_URL);
  log('vite', `ready at ${DEV_SERVER_URL}`);
  await startElectron();

  // Keep the process alive; children own the lifetime now.
  setInterval(() => {}, 1 << 30);
}

function killTree(child, signal = 'SIGTERM') {
  if (!child || child.exitCode !== null) return null;
  if (process.platform === 'win32') {
    // child.kill() on Windows only terminates the direct process — a
    // shell:true spawn (npm.cmd → node/vite) leaves grandchildren running
    // and holding ports. taskkill /T takes the whole tree.
    // SIGTERM first (plain /T lets apps flush/shut down gracefully);
    // /F only when the caller escalates to SIGKILL. Returns the taskkill
    // process so shutdown can await /F delivery before exiting (an
    // unawaited spawn + immediate process.exit can orphan the tree).
    const args = ['/pid', String(child.pid), '/T'];
    if (signal === 'SIGKILL') args.push('/F');
    return spawn('taskkill', args, { stdio: 'ignore' }).on('error', () => {});
  }
  try {
    // Negative PID signals the whole process group (spawnChild is detached).
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // already gone
    }
  }
}

async function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  const pending = [...children];
  for (const child of pending) {
    try {
      killTree(child, 'SIGTERM');
    } catch {
      // already gone
    }
  }
  // Give children (Electron's server child flushes sessions) a moment to
  // exit, then force-kill anything still holding a port.
  const deadline = Date.now() + 3000;
  while (children.size > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const taskkills = [];
  for (const child of children) {
    try {
      const killer = killTree(child, 'SIGKILL');
      if (killer) taskkills.push(killer);
    } catch {
      // already gone
    }
  }
  // On Windows the /F taskkill spawns are async: await their completion
  // (bounded) so process.exit can't orphan a still-living tree. POSIX
  // kill was synchronous and produces no entries here.
  if (taskkills.length > 0) {
    await Promise.race([
      Promise.all(taskkills.map((k) => new Promise((resolve) => k.once('exit', resolve)))),
      new Promise((resolve) => setTimeout(resolve, 2000)),
    ]);
  }
  process.exit(code);
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

main().catch((err) => {
  console.error(err);
  shutdown(1);
});
