import { useEffect, useCallback, useSyncExternalStore } from 'react';
import { toast } from 'sonner';
import { usePlayerStore } from '@/store/playerStore';
import { useAuthStore } from '@/store/authStore';
import { withBase } from '@/lib/base';
import { isQueueDragging } from '@/lib/queueDrag';
import {
  buildAudioUrl,
  buildTrackImageUrl,
  reportPlaybackStart,
  reportPlaybackProgress,
  reportPlaybackStopped,
  secondsToTicks,
  toJellyfinRepeatMode,
  type PlaybackReportInfo,
} from '@/api/jellyfin';

// ---------------------------------------------------------------------------
// Shared audio singleton.
//
// PlayerBar and ExpandedPlayer both mount useAudioPlayer(), so without this
// every hook instance would create its OWN new Audio() element — starting a
// duplicate stream to Jellyfin each time a track plays. All hook instances
// now reuse ONE module-level <audio> element and ONE set of listeners,
// subscriptions, media-session handlers, and keyboard shortcuts.
// ---------------------------------------------------------------------------

let sharedAudio: HTMLAudioElement | null = null;
let setupDone = false;

// Shared playback state (module scope + tiny pub/sub) so every hook instance
// stays in sync with the single audio element.
let currentTime = 0;
let duration = 0;
let isSeeking = false;
let muted = false;
const stateListeners = new Set<() => void>();

function emitState() {
  stateListeners.forEach((listener) => listener());
}

function subscribeToState(listener: () => void) {
  stateListeners.add(listener);
  return () => {
    stateListeners.delete(listener);
  };
}

// Tracks the *intended* playing state so audio element events don't create a
// feedback loop with the store's isPlaying state.
let playIntent = false;

// Generation counter: guards async play() rejections on fast skips so a
// stale rejection from track A can't pause freshly-loaded track B.
let loadGeneration = 0;

// ---------------------------------------------------------------------------
// Jellyfin playback reporting.
//
// One PlaySessionId per track playback, reported via the modern
// ReportPlaybackStart/Progress/Stopped endpoints so play counts,
// recently-played ordering, resume state, and the dashboard "Now Playing"
// indicator stay accurate. Every report is fire-and-forget and resolves
// silently on failure — reporting must never interrupt audio.
// ---------------------------------------------------------------------------

let playSessionId: string | null = null;
let lastProgressReportAt = 0;
const PROGRESS_INTERVAL_MS = 15000;
/** True once ReportPlaybackStart has been SENT for the current session
 * (set synchronously at the report sites, before/outside play() settling;
 * a rejected play() retires the session via stopPreviousPlayback, which
 * sends the matching Stopped). A track loaded while paused (queue
 * mutation) gets a session id at load time but must not report Start (or
 * Progress/Stopped) until it actually plays. */
let playStartSent = false;
let lastVolumeReportAt = 0;

function newPlaySessionId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
  } catch {
    // Fall through to the Math.random fallback below.
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function currentReportInfo(
  trackId: string,
  positionSeconds: number,
  extra?: { isPaused?: boolean }
): PlaybackReportInfo | null {
  // No session (logged out, or nothing playing) — nothing to report.
  if (!useAuthStore.getState().userId || !playSessionId) return null;
  const { volume, repeatMode } = usePlayerStore.getState();
  const clampedVolume = Number.isFinite(volume) ? Math.min(1, Math.max(0, volume)) : 0.8;
  return {
    itemId: trackId,
    playSessionId,
    positionTicks: secondsToTicks(positionSeconds),
    volumeLevel: Math.round(clampedVolume * 100),
    isMuted: muted,
    repeatMode: toJellyfinRepeatMode(repeatMode),
    ...extra,
  };
}

/**
 * Reports playback-stopped for whatever track the element currently holds
 * and retires its PlaySessionId. Also clears the "current" marker so a
 * subsequent loadTrack() always performs a fresh load. Uses the element's
 * live position (not the throttled module clock) so skip/end positions are exact.
 */
function stopPreviousPlayback(audio: HTMLAudioElement): void {
  const previousId = audio.dataset.currentTrackId;
  audio.dataset.currentTrackId = '';
  // Only report Stopped for a session that actually started — a
  // paused-loaded track never sent Start, so a Stopped would be bogus.
  if (previousId && playSessionId && playStartSent) {
    const info = currentReportInfo(previousId, Number.isFinite(audio.currentTime) ? audio.currentTime : currentTime);
    if (info) void reportPlaybackStopped(info);
  }
  playSessionId = null;
  playStartSent = false;
}

/** Sends ReportPlaybackStart for the loaded session if it hasn't started
 * yet (paused-load → user presses play). No-op once started. */
function ensurePlaybackStarted(audio: HTMLAudioElement): void {
  if (playStartSent) return;
  const id = audio.dataset.currentTrackId;
  if (!id || !playSessionId) return;
  const info = currentReportInfo(id, currentTime, { isPaused: false });
  // Only mark sent when a Start was actually dispatched (info is null when
  // logged out — the flag must stay false so guards keep blocking).
  if (info) {
    void reportPlaybackStart(info);
    playStartSent = true;
  }
}

function reportProgressForCurrentAudio(audio: HTMLAudioElement, isPaused: boolean): void {
  const id = audio.dataset.currentTrackId;
  // Never report Progress for a session that never sent Start (paused-load
  // from a queue mutation): Jellyfin would hold a phantom session.
  if (!id || !playSessionId || !playStartSent) return;
  lastProgressReportAt = Date.now();
  const pos = Number.isFinite(audio.currentTime) ? audio.currentTime : currentTime;
  const info = currentReportInfo(id, pos, { isPaused });
  if (info) void reportPlaybackProgress(info);
}

function getSharedAudio(): HTMLAudioElement {
  if (!sharedAudio) {
    sharedAudio = new Audio();
    sharedAudio.preload = 'none';
    sharedAudio.volume = usePlayerStore.getState().volume;
    sharedAudio.muted = muted;
  }

  if (!setupDone) {
    setupDone = true;
    attachAudioListeners(sharedAudio);
    attachStoreSubscriptions();
    attachMediaSession();
    attachKeyboardShortcuts();

    // One-time click listener to re-apply volume in case an autoplay policy
    // blocked the initial volume assignment.
    const applyVolume = () => {
      if (sharedAudio) sharedAudio.volume = usePlayerStore.getState().volume;
      document.removeEventListener('click', applyVolume);
    };
    document.addEventListener('click', applyVolume);
  }

  return sharedAudio;
}

function loadTrack(audio: HTMLAudioElement, forceReload = false) {
  const { queue, currentIndex, isPlaying, setPlaying } = usePlayerStore.getState();
  const track = queue[currentIndex];

  // Skip reloading if this is already the loaded track (e.g. queue reorder,
  // remove-from-queue). forceReload bypasses this for explicit replay
  // (click current track, Previous at start).
  if (track && audio.dataset.currentTrackId === track.Id && !forceReload) return;

  // Retire the previous session (reports stopped) before starting the next.
  stopPreviousPlayback(audio);
  // Reset the clock so the slider doesn't show the previous track's time.
  currentTime = 0;
  duration = 0;
  emitState();

  if (!track) {
    // Queue cleared / no current track — stop whatever is playing.
    playIntent = false;
    loadGeneration += 1;
    audio.pause();
    audio.src = '';
    audio.load();
    // Never leave a phantom isPlaying=true with nothing loaded (the UI
    // would show Pause over a dead element until a double-toggle).
    setPlaying(false);
    return;
  }

  const url = buildAudioUrl(track.Id);

  // Explicit track-change sequence to avoid stale states
  const generation = ++loadGeneration;
  audio.pause();
  audio.src = '';
  audio.load();
  audio.src = url;
  audio.dataset.currentTrackId = track.Id;
  playSessionId = newPlaySessionId();
  playStartSent = false;
  lastProgressReportAt = Date.now();
  // Queue mutations while paused/stopped (remove current track, reorder,
  // shuffle after end-of-queue) reach loadTrack with isPlaying=false.
  // Load the source so Play is instant, but don't start audible playback
  // or report Start — ensurePlaybackStarted fires on the eventual play.
  // (Play-intent actions — playTrack/playQueue/next/… — set isPlaying=true
  // in the same store update, so they take the playing path below.)
  if (!isPlaying) {
    playIntent = false;
    // preload='none' won't fetch metadata until play() — load explicitly
    // so duration/seek work while paused (abort errors from load() are
    // already ignored by the error handler's code-1 guard).
    audio.load();
    return;
  }
  const startInfo = currentReportInfo(track.Id, 0, { isPaused: false });
  if (startInfo) {
    void reportPlaybackStart(startInfo);
    playStartSent = true;
  }
  playIntent = true;
  audio.play().catch(() => {
    // Autoplay may be blocked; user will need to click play.
    // Guarded: ignore stale rejections from a superseded load.
    if (generation !== loadGeneration) return;
    playIntent = false;
    setPlaying(false);
    // Start was already reported above but nothing sounded: retire the
    // session (sends Stopped) so the server doesn't hold a phantom
    // "playing" session, and the next Play reloads fresh.
    stopPreviousPlayback(audio);
  });
}

function attachAudioListeners(audio: HTMLAudioElement) {
  audio.addEventListener('timeupdate', () => {
    if (isSeeking) return;
    currentTime = audio.currentTime;
    // Throttled progress reports keep the dashboard position fresh without
    // spamming the server on every frame.
    const now = Date.now();
    if (playIntent && now - lastProgressReportAt >= PROGRESS_INTERVAL_MS) {
      // Route through the guarded helper (checks session started-ness);
      // it also stamps lastProgressReportAt.
      reportProgressForCurrentAudio(audio, false);
    }
    emitState();
  });

  audio.addEventListener('loadedmetadata', () => {
    duration = audio.duration;
    emitState();
  });

  audio.addEventListener('ended', () => {
    const { repeatMode, next, setPlaying } = usePlayerStore.getState();

    if (repeatMode === 'one') {
      // Each loop is a new play server-side (play counts, recently-played).
      // Retire the old session and start a fresh one instead of replaying
      // under the same PlaySessionId forever.
      const id = audio.dataset.currentTrackId;
      stopPreviousPlayback(audio);
      if (!id) {
        next();
        return;
      }
      audio.src = buildAudioUrl(id);
      audio.dataset.currentTrackId = id;
      playSessionId = newPlaySessionId();
      lastProgressReportAt = Date.now();
      currentTime = 0;
      emitState();
      const startInfo = currentReportInfo(id, 0, { isPaused: false });
      if (startInfo) {
        void reportPlaybackStart(startInfo);
        playStartSent = true;
      }
      playIntent = true;
      const generation = ++loadGeneration;
      audio.play().catch(() => {
        if (generation !== loadGeneration) return;
        playIntent = false;
        setPlaying(false);
        stopPreviousPlayback(audio);
      });
      return;
    }

    // Natural track end completes the session server-side (play counts,
    // resume). stopPreviousPlayback also clears the "current" marker so the
    // track-change subscription forces a fresh reload even if the queue lands
    // back on the same track (e.g. repeat-all with a single-track queue).
    stopPreviousPlayback(audio);
    next();
  });

  // Track consecutive errors to avoid an infinite skip loop if every
  // track in the queue fails (e.g. server unreachable).
  let consecutiveErrors = 0;
  audio.addEventListener('error', () => {
    // Ignore aborts from our own load()/src swaps (pause + src='' + load()
    // fires MEDIA_ERR_ABORTED on some engines) and errors with no loaded
    // track — treating either as a track failure skips the wrong track.
    if (!audio.dataset.currentTrackId) return;
    if (audio.error?.code === 1) return;
    // Paused (or paused-loaded, never started): retire silently. Auto-
    // advancing via next() would set isPlaying=true and start the next
    // track out of nowhere; the user never asked for playback. Pressing
    // play afterwards reloads through the dataset-empty path.
    if (!playIntent) {
      stopPreviousPlayback(audio);
      // The retired track's duration/clock would otherwise linger in the UI
      // until the next loadTrack resets them.
      currentTime = 0;
      duration = 0;
      emitState();
      return;
    }
    consecutiveErrors += 1;
    // Retire the failed session before advancing so it isn't left dangling.
    stopPreviousPlayback(audio);
    const { setPlaying, next, queue, currentIndex, repeatMode } = usePlayerStore.getState();
    if (repeatMode === 'one' && currentIndex >= queue.length - 1) {
      // Error-skip under repeat-one at the queue end stops (next() treats
      // 'one' like 'off': only the natural-end handler loops it) — don't
      // toast "skipping to next" when there is no next.
      toast.error('Failed to play track — stopping');
      setPlaying(false);
      return;
    }
    if (consecutiveErrors >= 3) {
      toast.error('Multiple tracks failed to play — stopping');
      setPlaying(false);
      consecutiveErrors = 0;
      return;
    }
    toast.error('Failed to play track — skipping to next');
    next();
  });

  // Successful playback start clears the strike counter — transient failures
  // must not accumulate forever across otherwise healthy tracks.
  audio.addEventListener('playing', () => {
    consecutiveErrors = 0;
  });

  // Sync the store's isPlaying state with the audio element's actual state,
  // but only when it matches the intended state. This prevents a feedback
  // loop where the audio element's pause event (e.g. during buffering)
  // flips isPlaying to false, which then calls audio.pause(), etc.
  audio.addEventListener('play', () => {
    if (playIntent) usePlayerStore.getState().setPlaying(true);
  });
  audio.addEventListener('pause', () => {
    if (!playIntent) {
      usePlayerStore.getState().setPlaying(false);
      // timeupdate stops firing while paused, so report the paused position
      // explicitly (no-op when nothing is loaded — marker is empty then).
      // Sync the module clock too so a subsequent Stopped uses the exact spot.
      currentTime = Number.isFinite(audio.currentTime) ? audio.currentTime : currentTime;
      reportProgressForCurrentAudio(audio, true);
    }
  });
  audio.addEventListener('seeked', () => {
    currentTime = Number.isFinite(audio.currentTime) ? audio.currentTime : currentTime;
    emitState();
  });
}

function attachStoreSubscriptions() {
  // Track change: load a new source only when the actual current track changes,
  // or when playNonce bumps (explicit replay of the same track).
  usePlayerStore.subscribe((state, prev) => {
    if (!sharedAudio) return;
    const trackChanged =
      state.queue !== prev.queue || state.currentIndex !== prev.currentIndex;
    const replayRequested = state.playNonce !== prev.playNonce;
    if (!trackChanged && !replayRequested) return;
    // forceReload on ANY nonce bump: playTrack under shuffle produces a new
    // queue array (trackChanged=true) even when re-clicking the current
    // track — gating on !trackChanged defeated the restart there. A
    // different-track load is unaffected (same-Id skip never applied).
    loadTrack(sharedAudio, replayRequested);
  });

  // End-of-queue stop (repeat off, user pressed Next on last track): retire
  // the session server-side. Distinct from pause (which sends Progress).
  usePlayerStore.subscribe((state, prev) => {
    if (!sharedAudio || state.stopRequestId === prev.stopRequestId) return;
    stopPreviousPlayback(sharedAudio);
    playIntent = false;
    currentTime = 0;
    emitState();
  });

  // Play/pause control
  usePlayerStore.subscribe((state, prev) => {
    if (!sharedAudio || state.isPlaying === prev.isPlaying) return;
    playIntent = state.isPlaying;
    if (state.isPlaying) {
      const { queue, currentIndex } = usePlayerStore.getState();
      if (queue.length === 0) {
        // Nothing to play — revert the phantom toggle.
        playIntent = false;
        usePlayerStore.getState().setPlaying(false);
        return;
      }
      if (!sharedAudio.dataset.currentTrackId) {
        // Retired after end-of-queue stop (or fresh boot with persisted
        // index): reload the current track instead of deadlocking.
        const track = queue[currentIndex];
        if (!track) {
          playIntent = false;
          usePlayerStore.getState().setPlaying(false);
          return;
        }
        loadTrack(sharedAudio, true);
        return;
      }
      ensurePlaybackStarted(sharedAudio);
      const generation = ++loadGeneration;
      const audio = sharedAudio;
      audio.play().catch(() => {
        if (generation !== loadGeneration) return;
        playIntent = false;
        usePlayerStore.getState().setPlaying(false);
        stopPreviousPlayback(audio);
      });
    } else {
      sharedAudio.pause();
    }
  });

  // Volume control — push the new level so dashboard position/volume stays fresh.
  // Throttled: the slider fires continuously while dragging, and reporting
  // on every tick spams Progress POSTs. The level still applies locally
  // immediately, and pause/next-progress reports carry the final value.
  usePlayerStore.subscribe((state, prev) => {
    if (!sharedAudio || state.volume === prev.volume) return;
    sharedAudio.volume = state.volume;
    const now = Date.now();
    if (playIntent && now - lastVolumeReportAt >= 5000) {
      lastVolumeReportAt = now;
      reportProgressForCurrentAudio(sharedAudio, false);
    }
  });

  // Best-effort Stopped on tab close/reload so dashboard "Now Playing"
  // doesn't stick. Uses sendBeacon (survives unload); falls back to fetch.
  window.addEventListener('beforeunload', () => {
    try {
      const audio = sharedAudio;
      const id = audio?.dataset.currentTrackId;
      if (!id || !playSessionId || !playStartSent) return;
      const { userId } = useAuthStore.getState();
      if (!userId) return;
      const pos = audio && Number.isFinite(audio.currentTime) ? audio.currentTime : currentTime;
      const body = JSON.stringify({
        ItemId: id,
        MediaSourceId: id,
        PlaySessionId: playSessionId,
        PositionTicks: secondsToTicks(pos),
      });
      // Report directly to the proxy path so it works even as axios tears down.
      // withBase-aware so subpath hosting (/siren) works.
      const url = withBase('/api/proxy/Sessions/Playing/Stopped');
      if (typeof navigator.sendBeacon === 'function') {
        try {
          // sendBeacon doesn't send cookies in all contexts; server will 401
          // and we ignore — still best-effort.
          navigator.sendBeacon(url, new Blob([body], { type: 'application/json' }));
          return;
        } catch {
          // fall through
        }
      }
      void reportPlaybackStopped({
        itemId: id,
        playSessionId,
        positionTicks: secondsToTicks(pos),
      });
    } catch {
      // never block unload
    }
  });
}

function attachMediaSession() {
  if (!('mediaSession' in navigator)) return;

  let lastTrackId: string | undefined;

  const updateMetadata = () => {
    const { queue, currentIndex } = usePlayerStore.getState();
    const track = queue[currentIndex];
    if (track?.Id === lastTrackId) return;
    lastTrackId = track?.Id;
    if (!track) return;
    let artwork: MediaImage[] | undefined;
    try {
      const artUrl = buildTrackImageUrl(track, 512);
      if (artUrl) artwork = [{ src: artUrl, sizes: '512x512', type: 'image/jpeg' }];
    } catch {
      artwork = undefined;
    }
    navigator.mediaSession.metadata = new MediaMetadata({
      title: track.Name,
      artist: track.Artists?.[0] || track.AlbumArtist || 'Unknown Artist',
      album: track.Album || '',
      ...(artwork ? { artwork } : {}),
    });
  };

  updateMetadata();
  usePlayerStore.subscribe(updateMetadata);

  navigator.mediaSession.setActionHandler('play', () => {
    const audio = getSharedAudio();
    if (!audio.dataset.currentTrackId) {
      // Session retired (end-of-queue stop) or never loaded: flipping the
      // store to playing makes the play/pause subscription reload the
      // current track with a fresh reported session. Calling audio.play()
      // here directly would replay the leftover src with no Start report.
      // (If the store already says playing, that subscription won't fire
      // on a no-change set — reload directly.)
      if (usePlayerStore.getState().isPlaying) {
        loadTrack(audio, true);
      } else {
        usePlayerStore.getState().setPlaying(true);
      }
      return;
    }
    playIntent = true;
    ensurePlaybackStarted(audio);
    // Sync the store immediately rather than depending on the async
    // 'play' event to flip isPlaying (it may never fire if already paused).
    usePlayerStore.getState().setPlaying(true);
    const generation = ++loadGeneration;
    audio
      .play()
      .catch(() => {
        if (generation !== loadGeneration) return;
        playIntent = false;
        usePlayerStore.getState().setPlaying(false);
        stopPreviousPlayback(audio);
      });
  });
  navigator.mediaSession.setActionHandler('pause', () => {
    playIntent = false;
    // Sync the store immediately: relying on the async 'pause' event
    // leaves isPlaying=true stuck when the element was already paused
    // (no event fires), so the UI disagrees with reality until toggled twice.
    usePlayerStore.getState().setPlaying(false);
    getSharedAudio().pause();
  });
  navigator.mediaSession.setActionHandler('nexttrack', () => usePlayerStore.getState().next());
  navigator.mediaSession.setActionHandler('previoustrack', () => usePlayerStore.getState().previous());
}

function attachKeyboardShortcuts() {
  const handler = (e: KeyboardEvent) => {
    // Modified shortcuts are the browser's/OS's, never playback's.
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    // Held-key auto-repeat: Space would machine-gun togglePlay (each flip
    // restarting/stopping) and 'm' would strobe mute. Arrows deliberately
    // repeat (hold-to-scrub).
    if (e.repeat && (e.code === 'Space' || e.key === 'm' || e.key === 'M')) return;
    // A dnd-kit keyboard drag owns the arrow keys (and Space) meanwhile.
    if (isQueueDragging()) return;
    // Don't trigger when typing in inputs or contenteditable elements,
    // and let native controls keep their keys: Space/Enter activate a
    // focused button/link (global Space would toggle play instead of the
    // control), arrows drive selects, Radix sliders, and menus (global
    // arrows would double-seek), and 'm' in a <select> jumps options.
    const target = e.target as HTMLElement;
    if (
      target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.tagName === 'SELECT' ||
      target.isContentEditable
    ) {
      return;
    }
    const closest = (sel: string) => target.closest?.(sel) != null;
    if (e.code === 'Space' && closest('button, a, [role="button"], [role="menuitem"], [role="tab"]')) {
      return;
    }
    if (
      (e.key === 'ArrowLeft' || e.key === 'ArrowRight') &&
      closest('[role="slider"], [role="menu"], [role="listbox"]')
    ) {
      return;
    }

    const audio = getSharedAudio();

    if (e.code === 'Space') {
      e.preventDefault();
      // No queue → nothing to play; toggling would flip a phantom isPlaying
      // state that the audio element can never satisfy.
      if (usePlayerStore.getState().queue.length > 0) {
        usePlayerStore.getState().togglePlay();
      }
    } else if (e.key === 'ArrowRight') {
      audio.currentTime = Math.min(audio.currentTime + 5, audio.duration || 0);
      currentTime = audio.currentTime;
      emitState();
      reportProgressForCurrentAudio(audio, !audio.paused && playIntent ? false : true);
    } else if (e.key === 'ArrowLeft') {
      audio.currentTime = Math.max(audio.currentTime - 5, 0);
      currentTime = audio.currentTime;
      emitState();
      reportProgressForCurrentAudio(audio, !audio.paused && playIntent ? false : true);
    } else if (e.key === 'm' || e.key === 'M') {
      // Radix menus/listboxes use type-ahead: 'm' there must move focus,
      // not toggle mute underneath the open menu.
      if (closest('[role="menu"], [role="listbox"]')) return;
      setMuted(!muted);
    }
  };

  window.addEventListener('keydown', handler);
}

function setMuted(value: boolean) {
  if (muted === value) return;
  muted = value;
  if (sharedAudio) {
    sharedAudio.muted = value;
    if (playIntent) reportProgressForCurrentAudio(sharedAudio, false);
  }
  emitState();
}

export function useAudioPlayer() {
  // Ensure the shared element + one-time setup exist. Idempotent — the
  // element and listeners persist for the lifetime of the page, so music
  // keeps playing across route changes.
  useEffect(() => {
    getSharedAudio();
  }, []);

  const currentTimeSnapshot = useSyncExternalStore(subscribeToState, () => currentTime);
  const durationSnapshot = useSyncExternalStore(subscribeToState, () => duration);
  const isSeekingSnapshot = useSyncExternalStore(subscribeToState, () => isSeeking);
  const isMutedSnapshot = useSyncExternalStore(subscribeToState, () => muted);

  const seek = useCallback((time: number) => {
    if (!Number.isFinite(time)) return;
    const clamped = Math.max(0, time);
    const audio = getSharedAudio();
    audio.currentTime = clamped;
    currentTime = clamped;
    emitState();
  }, []);

  const startSeek = useCallback(() => {
    isSeeking = true;
    emitState();
  }, []);

  const endSeek = useCallback(() => {
    isSeeking = false;
    // A seek invalidates the server's last known position — report it
    // immediately rather than waiting for the next throttled tick.
    const id = getSharedAudio().dataset.currentTrackId;
    if (id && playSessionId && playStartSent) {
      lastProgressReportAt = Date.now();
      const info = currentReportInfo(id, currentTime, { isPaused: !playIntent });
      if (info) void reportPlaybackProgress(info);
    }
    emitState();
  }, []);

  const toggleMute = useCallback(() => {
    setMuted(!muted);
  }, []);

  return {
    currentTime: currentTimeSnapshot,
    duration: durationSnapshot,
    isSeeking: isSeekingSnapshot,
    isMuted: isMutedSnapshot,
    seek,
    startSeek,
    endSeek,
    toggleMute,
  };
}