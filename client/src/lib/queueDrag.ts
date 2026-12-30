/**
 * Set by RightSidebar while a dnd-kit queue drag is active. The global
 * keyboard handler in useAudioPlayer consults it: arrow keys drive the
 * keyboard drag (sortableKeyboardCoordinates), so global seek must not
 * also fire mid-drag. Module-level flag (not React state) so the
 * window keydown listener can read it synchronously with no re-render.
 */
let dragging = false;

export function setQueueDragging(value: boolean): void {
  dragging = value;
}

export function isQueueDragging(): boolean {
  return dragging;
}
