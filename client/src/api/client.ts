import axios from 'axios';
import { useAuthStore } from '@/store/authStore';
import { withBase } from '@/lib/base';

export const apiClient = axios.create({
  baseURL: withBase('/api'),
  timeout: 30000,
  // Send the httpOnly session cookie on every request.
  withCredentials: true,
});

// Playback reporting must never log the user out mid-song: it uses a bare
// client with no 401 interceptor so an expired session just fails silently.
export const reportClient = axios.create({
  baseURL: withBase('/api'),
  timeout: 10000,
  withCredentials: true,
});

/**
 * Single-flight restore: when the session cookie expires, many in-flight
 * requests 401 at once. Trading the restore token per-request races the
 * server's per-restore rotation — losers would present an already-rotated
 * (grace-window) token and, worse, the winner's rotated replacement was
 * discarded, breaking the next silent restore. Share one in-flight
 * promise and persist any rotated token exactly once.
 */
// Keyed by token: a caller presenting a NEW token (after re-login) must
// not join a stale flight started with the old token.
let restoreInFlight: { token: string; promise: Promise<void> } | null = null;
function restoreSessionOnce(token: string): Promise<void> {
  if (!restoreInFlight || restoreInFlight.token !== token) {
    const holder: { token: string; promise: Promise<void> } = {
      token,
      promise: Promise.resolve(),
    };
    holder.promise = (async () => {
      const res = await apiClient.post<{ restoreToken?: string }>('/auth/restore', { token });
      const rotated = res.data?.restoreToken;
      // Persist only if the presented token is still the store's token: a
      // logout (or re-login) that landed while this restore was in flight
      // must not have a just-rotated credential written back over the
      // cleared/replaced state.
      if (typeof rotated === 'string' && rotated && useAuthStore.getState().restoreToken === token) {
        useAuthStore.getState().setRestoreToken(rotated);
      }
    })().finally(() => {
      if (restoreInFlight === holder) restoreInFlight = null;
    });
    restoreInFlight = holder;
  }
  return restoreInFlight.promise;
}

// Response interceptor: handle 401 by deleting the server session, clearing
// local state, and redirecting to login.
//
// - /auth/* endpoints are exempt: a 401 from /auth/login is just a wrong
//   password and must NOT wipe the form via a forced reload.
// - The server-side session delete is awaited before navigating; a
//   fire-and-forget POST would be aborted by the redirect, leaving an
//   orphaned session (with a live Jellyfin token) until its TTL expires.
apiClient.interceptors.response.use(
  (response) => response,
  async (error) => {
    const status = error.response?.status;
    // Machine-readable failure code (see server/src/types.ts). Older servers
    // and the Electron bridge's synthetic errors do not send one, so fall back
    // to the status check below for untagged responses.
    const code: string | undefined = error.response?.data?.code;
    const requestUrl: string = error.config?.url || '';
    // Pathname-based so this stays correct under a subpath base (withBase)
    // and if baseURL ever becomes absolute. error.config.url is the relative
    // path as passed ('/auth/...'), but be defensive either way.
    // Anchor to the API auth prefix so a future /proxy path containing
    // "/auth/" can't falsely suppress logout.
    let requestPath = requestUrl;
    try {
      requestPath = new URL(requestUrl, 'http://localhost').pathname;
    } catch {
      // keep raw value
    }
    const isAuthRoute =
      requestPath === '/auth/login' ||
      requestPath === '/auth/logout' ||
      requestPath === '/auth/session' ||
      requestPath === '/auth/restore';
    // When a code is present, require both the Siren session-failure code and a
    // 401, so a relayed body carrying a coincidental code at another status
    // cannot force logout; untagged responses keep the status-only behavior.
    // Only UPSTREAM_UNAUTHORIZED forces re-login (revoked token / password
    // change). UPSTREAM_FORBIDDEN (denied library/item) stays visible as an
    // error — re-login would not fix it and could trap restricted users in a
    // login → 403 → logout loop.
    const isUnauthenticated = code
      ? (code === 'NOT_AUTHENTICATED' && status === 401) ||
        (code === 'UPSTREAM_UNAUTHORIZED' && (status === 502 || status === 401 || status === 403))
      : status === 401;
    if (isUnauthenticated && !isAuthRoute) {
      // A browser that clears cookies on exit still keeps localStorage, so
      // trade the stored device token for a fresh cookie and retry once
      // before forcing a re-login. The flag stops a retry loop when the
      // restored cookie still gets rejected (revoked token, server reset).
      const restoreToken = useAuthStore.getState().restoreToken;
      const capturedUserId = useAuthStore.getState().userId;
      const config = error.config as
        | (typeof error.config & { _sirenRestored?: boolean })
        | undefined;
      let restoreSucceeded = false;
      if (restoreToken && config && !config._sirenRestored) {
        config._sirenRestored = true;
        try {
          await restoreSessionOnce(restoreToken);
          restoreSucceeded = true;
          return apiClient.request(config);
        } catch (restoreError) {
          // Only a definitive 401 means the token is dead. A network failure
          // or server restart must not wipe the saved login — keep it for
          // the next request/boot.
          const restoreStatus = (restoreError as { response?: { status?: number } })?.response
            ?.status;
          if (restoreStatus !== 401) return Promise.reject(error);
          // Invalid/expired token — fall through to a full logout.
        }
      }
      // Freshness check: if a logout+re-login changed the identity while
      // the restore was in flight, this stale 401 must not wipe the new
      // session — reject the original error and let the new session's
      // own requests proceed.
      {
        const now = useAuthStore.getState();
        // Our OWN successful restore may have rotated+persisted the token
        // during flight — that change is expected and must not trip this.
        // Any other identity/token change came from a concurrent
        // logout+re-login and wins over this stale continuation.
        const identityChanged =
          (now.user !== null && now.userId !== capturedUserId) ||
          (!restoreSucceeded && now.restoreToken !== restoreToken);
        if (identityChanged) return Promise.reject(error);
      }
      // Store logout FIRST: its clearQueue fires the Jellyfin Stopped
      // report while the session cookie still works; deleting the session
      // first made that report 401 silently. The report is fire-and-forget,
      // so it races the reload below (beforeunload beacon is the backstop
      // when the session is still started at unload).
      useAuthStore.getState().logout();
      try {
        await apiClient.post('/auth/logout');
      } catch {
        // Best effort — the session also expires via TTL.
      }
      // Only reload if STILL logged out: a fast re-login during the await
      // above must not be clobbered by this stale continuation.
      if (!useAuthStore.getState().user) {
        window.location.href = withBase('/login');
      }
    }
    return Promise.reject(error);
  }
);