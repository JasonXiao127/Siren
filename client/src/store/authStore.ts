import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { usePlayerStore } from './playerStore';

interface User {
  id: string;
  name: string;
}

interface AuthState {
  serverUrl: string;
  userId: string;
  user: User | null;
  deviceId: string;
  /**
   * Long-lived per-device credential returned by /auth/login. A browser that
   * clears cookies on exit still keeps localStorage, so this lets the app
   * silently obtain a fresh session cookie on boot instead of asking for the
   * password again.
   */
  restoreToken: string;
  login: (serverUrl: string, userId: string, user: User, restoreToken?: string) => void;
  logout: () => void;
  /** Persists a rotated restore token (server rotates on every restore). */
  setRestoreToken: (restoreToken: string) => void;
}

const DEVICE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

function getOrCreateDeviceId(): string {
  const STORAGE_KEY = 'siren-device-id';
  // Storage can throw (blocked cookies/site data, private mode quotas) —
  // this runs at module load, before any ErrorBoundary, so a throw here
  // would white-screen the app. Fall back to the in-memory id below.
  let existing: string | null = null;
  try {
    existing = localStorage.getItem(STORAGE_KEY);
  } catch {
    existing = null;
  }
  if (existing && DEVICE_ID_RE.test(existing)) return existing;

  // crypto.randomUUID() requires a secure context (https:, or http://localhost).
  // On plain-http LAN IP access it's unavailable, which would throw and crash
  // the whole app on load. Fall back to a v4-style random id in that case.
  const newId =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
          const r = (Math.random() * 16) | 0;
          const v = c === 'x' ? r : (r & 0x3) | 0x8;
          return v.toString(16);
        });
  try {
    localStorage.setItem(STORAGE_KEY, newId);
  } catch {
    // Ephemeral id for this session only (see above).
  }
  return newId;
}

export const useAuthStore = create<AuthState>()(
  persist(
    (set) => ({
      serverUrl: '',
      userId: '',
      user: null,
      deviceId: getOrCreateDeviceId(),
      restoreToken: '',

      login: (serverUrl, userId, user, restoreToken = '') =>
        set({ serverUrl, userId, user, restoreToken }),

      logout: () => {
        // Stop playback and drop the queue FIRST, while userId is still
        // set: clearQueue retires the Jellyfin playback session (Stopped
        // report needs the userId), and only then clear auth. Logout is
        // SPA navigation (no reload on this path), so without this the
        // previous user's song keeps playing on the login screen,
        // auto-advances through their queue, and the next user on this
        // device inherits the queue. playerStore imports nothing from
        // authStore, so no cycle.
        usePlayerStore.getState().clearQueue();
        set({ serverUrl: '', userId: '', user: null, restoreToken: '' });
      },

      setRestoreToken: (restoreToken) => set({ restoreToken }),
    }),
    {
      name: 'siren-auth',
      partialize: (state) => ({
        serverUrl: state.serverUrl,
        userId: state.userId,
        user: state.user,
        restoreToken: state.restoreToken,
      }),
      // partialize is write-only; always keep the in-memory deviceId so a
      // corrupt or stale persisted blob can't replace it during rehydration.
      // Allowlist-merge with type checks: a hand-edited/corrupt blob must
      // not be able to shadow actions (login: 123) or inject wrong-typed
      // fields — only the four persisted fields, each shape-validated.
      merge: (persisted, current) => {
        const p = (persisted ?? {}) as Partial<AuthState>;
        const persistedUser = p.user;
        const userValid =
          persistedUser === null ||
          (typeof persistedUser === 'object' &&
            typeof (persistedUser as User).id === 'string' &&
            typeof (persistedUser as User).name === 'string');
        return {
          ...current,
          serverUrl: typeof p.serverUrl === 'string' ? p.serverUrl : current.serverUrl,
          userId: typeof p.userId === 'string' ? p.userId : current.userId,
          restoreToken: typeof p.restoreToken === 'string' ? p.restoreToken : current.restoreToken,
          user: userValid ? (persistedUser as User | null) : current.user,
          deviceId: current.deviceId,
        };
      },
    }
  )
);
