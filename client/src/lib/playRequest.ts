/**
 * App-wide sequence for async "fetch tracks → start playback" requests.
 *
 * Per-component refs (the previous scheme) had two holes: a slow fetch
 * from an unmounted page could still fire playQueue after navigation,
 * and cross-page clicks (Search play overridden by Albums play) raced
 * with no shared ordering — the slower fetch won regardless of click
 * order. A module-level counter gives last-click-wins across the whole
 * app. Callers must ALSO re-check the auth userId after the await (see
 * handlePlayAlbum): a logout during the fetch clears the queue, and a
 * late playQueue would resurrect the previous user's tracks.
 */
let seq = 0;

export function beginPlayRequest(): number {
  seq += 1;
  return seq;
}

export function isLatestPlayRequest(id: number): boolean {
  return id === seq;
}
