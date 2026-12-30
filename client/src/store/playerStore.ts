import { create } from 'zustand';
import { persist } from 'zustand/middleware';

export interface Track {
  Id: string;
  Name: string;
  AlbumId?: string;
  Album?: string;
  AlbumArtist?: string;
  Artists?: string[];
  RunTimeTicks?: number;
  IndexNumber?: number;
  /** Jellyfin playlist entry ID — needed to remove a specific song row from a playlist */
  PlaylistItemId?: string;
  ImageTags?: {
    Primary?: string;
    Thumb?: string;
  };
  UserData?: {
    IsFavorite?: boolean;
    PlayCount?: number;
    PlayedPercentage?: number;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export type RepeatMode = 'off' | 'all' | 'one';

interface PlayerState {
  queue: Track[];
  currentIndex: number;
  isPlaying: boolean;
  volume: number;
  shuffle: boolean;
  repeatMode: RepeatMode;
  /** Incremented to force a reload even when queue/index are unchanged (replay same track). */
  playNonce: number;
  /** Incremented when the queue hits the end (repeat off) so the audio layer can retire the session. */
  stopRequestId: number;
  playTrack: (track: Track, queue: Track[]) => void;
  playQueue: (queue: Track[], startIndex?: number) => void;
  playQueueAt: (queue: Track[], startIndex: number) => void;
  playSingle: (track: Track) => void;
  jumpTo: (index: number) => void;
  playShuffled: (queue: Track[]) => void;
  next: () => void;
  previous: () => void;
  togglePlay: () => void;
  setVolume: (volume: number) => void;
  setShuffle: (shuffle: boolean) => void;
  setRepeatMode: (mode: RepeatMode) => void;
  removeFromQueue: (index: number) => void;
  clearQueue: () => void;
  reorderQueue: (fromIndex: number, toIndex: number) => void;
  setPlaying: (isPlaying: boolean) => void;
}

/**
 * Shuffles a queue in place while keeping the track at `currentIndex`
 * in its current position, so the currently playing track isn't interrupted.
 */
function shuffleQueue(queue: Track[], currentIndex: number): Track[] {
  if (queue.length <= 1) return [...queue];

  const shuffled = [...queue];

  if (currentIndex < 0) {
    // No current track — shuffle the entire queue
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const held = shuffled[i]!;
      shuffled[i] = shuffled[j]!;
      shuffled[j] = held;
    }
    return shuffled;
  }

  const [currentTrack] = shuffled.splice(currentIndex, 1);
  // Out-of-range index (shouldn't happen — callers maintain the invariant,
  // but the types don't enforce it): the splice above removed nothing, so
  // return the queue as-is rather than reinserting `undefined` as a track.
  if (!currentTrack) return shuffled;

  // Fisher–Yates shuffle the rest
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const held = shuffled[i]!;
    shuffled[i] = shuffled[j]!;
    shuffled[j] = held;
  }

  // Put the current track back at its original position
  shuffled.splice(currentIndex, 0, currentTrack);

  return shuffled;
}

/**
 * Shuffles the ENTIRE queue — no track is kept in place. Used when starting
 * a fresh shuffled playback so the first song is truly random.
 */
function shuffleEntireQueue(queue: Track[]): Track[] {
  if (queue.length <= 1) return [...queue];

  const shuffled = [...queue];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const held = shuffled[i]!;
    shuffled[i] = shuffled[j]!;
    shuffled[j] = held;
  }
  return shuffled;
}

export const usePlayerStore = create<PlayerState>()(
  persist(
    (set, get) => ({
      queue: [],
      currentIndex: -1,
      isPlaying: false,
      volume: 0.8,
      shuffle: false,
      repeatMode: 'off',
      playNonce: 0,
      stopRequestId: 0,

      playTrack: (track, queue) =>
        set((state) => {
          const startIndex = queue.findIndex((t) => t.Id === track.Id);
          return {
            queue: state.shuffle ? shuffleQueue(queue, startIndex) : queue,
            currentIndex: startIndex,
            isPlaying: true,
            playNonce: state.playNonce + 1,
          };
        }),

      playQueue: (queue, startIndex = 0) =>
        set((state) => ({
          // When shuffle is on, shuffle the ENTIRE queue and start at the top
          // of the shuffled order. The first song is therefore random, and the
          // player starts at index 0 rather than jumping to a random index.
          queue: state.shuffle ? shuffleEntireQueue(queue) : queue,
          currentIndex: state.shuffle ? 0 : startIndex,
          isPlaying: true,
          playNonce: state.playNonce + 1,
        })),

      /**
       * Plays from a specific index, anchoring that entry even under
       * shuffle (shuffleQueue keeps it in place) — unlike playQueue, which
       * discards the index under shuffle. Index-based (not find-by-Id) so
       * playlists containing the same song twice start at the clicked copy.
       */
      playQueueAt: (queue, startIndex) => {
        if (!Number.isInteger(startIndex) || queue.length === 0 || startIndex < 0 || startIndex >= queue.length) return;
        set((state) => ({
          queue: state.shuffle ? shuffleQueue(queue, startIndex) : queue,
          currentIndex: startIndex,
          isPlaying: true,
          playNonce: state.playNonce + 1,
        }));
      },

      /**
       * Plays a single track by inserting it at the top of the queue
       * (right after the currently playing track) without clearing the
       * existing queue. Used for one-off plays from grids like Home.
       */
      playSingle: (track) =>
        set((state) => {
          // Clicking the already-current track restarts it (nonce bump
          // forces a reload) instead of inserting a duplicate copy that
          // never restarts and accumulates on repeated clicks.
          if (state.queue[state.currentIndex]?.Id === track.Id) {
            return { isPlaying: true, playNonce: state.playNonce + 1 };
          }
          const queue = [...state.queue];
          const insertAt = state.currentIndex + 1;
          queue.splice(insertAt, 0, track);
          return {
            queue,
            currentIndex: insertAt,
            isPlaying: true,
            playNonce: state.playNonce + 1,
          };
        }),

      /**
       * Jumps to a specific index in the existing queue and starts playing
       * from that position. Used when clicking a track in the queue panel.
       */
      jumpTo: (index) =>
        set((state) => {
          if (index < 0 || index >= state.queue.length) return state;
          return { currentIndex: index, isPlaying: true, playNonce: state.playNonce + 1 };
        }),

      playShuffled: (queue) => {
        if (queue.length === 0) return;

        // Shuffle the ENTIRE queue — no track kept in place. The first track
        // is already random, so we start at index 0 instead of jumping the
        // player to a random index.
        const shuffled = shuffleEntireQueue(queue);

        set((state) => ({
          queue: shuffled,
          currentIndex: 0,
          isPlaying: true,
          shuffle: true,
          playNonce: state.playNonce + 1,
        }));
      },

      next: () => {
        const { queue, currentIndex, shuffle, repeatMode, playNonce } = get();
        if (queue.length === 0) return;

        // NOTE: no repeatMode === 'one' guard here — the audio hook handles
        // repeat-one before calling next() on natural track end. This
        // function is only reached by user intent (Next button, media keys,
        // error-skip), which must always advance.

        let nextIndex = currentIndex + 1;
        let wrapped = false;

        if (nextIndex >= queue.length) {
          if (repeatMode === 'all') {
            // Queue wrapped around — reshuffle the entire queue so the loop
            // doesn't always replay the same head track when shuffle is on.
            nextIndex = 0;
            wrapped = true;
            if (shuffle) {
              set({
                queue: shuffleEntireQueue(queue),
                currentIndex: nextIndex,
                isPlaying: true,
                // Single-track queue: index is unchanged by the wrap, so
                // without a nonce bump the audio subscription sees no track
                // change and never replays (deadlock with isPlaying=true).
                playNonce: playNonce + 1,
              });
              return;
            }
          } else {
            // End of queue with repeat off: stop and ask the audio layer to
            // retire the session (reports Stopped). Keeps index so the UI
            // still shows the last track.
            set((state) => ({ isPlaying: false, stopRequestId: state.stopRequestId + 1 }));
            return;
          }
        }

        // Wrapped single-track (or same-index) case needs the nonce bump
        // for the same reason as the shuffle branch above.
        set({
          currentIndex: nextIndex,
          isPlaying: true,
          ...(wrapped ? { playNonce: playNonce + 1 } : {}),
        });
      },

      previous: () => {
        const { queue, currentIndex, repeatMode } = get();
        if (queue.length === 0) return;

        let prevIndex = currentIndex - 1;
        if (prevIndex < 0) {
          // With repeat off, Previous at the start restarts the first track
          // instead of wrapping to the end (standard player behavior).
          if (repeatMode === 'all') {
            prevIndex = queue.length - 1;
          } else {
            prevIndex = 0;
          }
        }

        set((state) => ({ currentIndex: prevIndex, isPlaying: true, playNonce: state.playNonce + 1 }));
      },

      togglePlay: () =>
        set((state) => {
          // No queue → nothing to play; toggling would flip a phantom
          // isPlaying state that the audio element can never satisfy.
          if (state.queue.length === 0) return state;
          return { isPlaying: !state.isPlaying };
        }),

      // Clamp at the store boundary: a NaN/out-of-range volume throws on
      // `audio.volume =` assignment downstream. Only slider callers today
      // (range-guarded), but keep the invariant local.
      setVolume: (volume) =>
        set((state) => ({
          volume: Number.isFinite(volume) ? Math.min(1, Math.max(0, volume)) : state.volume,
        })),

      setShuffle: (shuffle) =>
        set((state) => {
          if (shuffle === state.shuffle) return state;

          if (shuffle) {
            // Shuffle the queue in place, keeping the current track put
            return {
              shuffle: true,
              queue: shuffleQueue(state.queue, state.currentIndex),
            };
          }

          // Turning shuffle off leaves the queue untouched
          return { shuffle: false };
        }),

      setRepeatMode: (repeatMode) => set({ repeatMode }),

      removeFromQueue: (index) =>
        set((state) => {
          const queue = [...state.queue];
          queue.splice(index, 1);

          let currentIndex = state.currentIndex;
          if (index < currentIndex) {
            currentIndex -= 1;
          } else if (index === currentIndex) {
            currentIndex = Math.min(currentIndex, queue.length - 1);
          }

          // Empty queue must not leave a phantom isPlaying=true (the Play
          // button would show Pause forever — togglePlay no-ops on empty).
          return { queue, currentIndex, isPlaying: queue.length === 0 ? false : state.isPlaying };
        }),

      clearQueue: () => set({ queue: [], currentIndex: -1, isPlaying: false }),

      reorderQueue: (fromIndex, toIndex) =>
        set((state) => {
          if (
            fromIndex < 0 ||
            toIndex < 0 ||
            fromIndex >= state.queue.length ||
            toIndex >= state.queue.length ||
            fromIndex === toIndex
          ) {
            return state;
          }

          const queue = [...state.queue];
          const [moved] = queue.splice(fromIndex, 1);
          if (!moved) return state;
          queue.splice(toIndex, 0, moved);

          let currentIndex = state.currentIndex;
          if (fromIndex === currentIndex) {
            currentIndex = toIndex;
          } else if (fromIndex < currentIndex && toIndex >= currentIndex) {
            currentIndex -= 1;
          } else if (fromIndex > currentIndex && toIndex <= currentIndex) {
            currentIndex += 1;
          }

          return { queue, currentIndex };
        }),

      setPlaying: (isPlaying) => set({ isPlaying }),
    }),
    {
      name: 'siren-player',
      partialize: (state) => ({
        volume: state.volume,
        shuffle: state.shuffle,
        repeatMode: state.repeatMode,
      }),
      // Allowlist-merge: only the three persisted prefs, shape-validated.
      // The default merge would let a tampered blob inject queue/isPlaying
      // or wrong-typed values into the live store.
      merge: (persisted, current) => {
        const p = (persisted ?? {}) as Partial<PlayerState>;
        return {
          ...current,
          volume:
            typeof p.volume === 'number' && Number.isFinite(p.volume)
              ? Math.min(1, Math.max(0, p.volume))
              : current.volume,
          shuffle: typeof p.shuffle === 'boolean' ? p.shuffle : current.shuffle,
          repeatMode:
            p.repeatMode === 'off' || p.repeatMode === 'all' || p.repeatMode === 'one'
              ? p.repeatMode
              : current.repeatMode,
        };
      },
    }
  )
);