/** Focus and typewriter modes: pure helpers shared by both editors. The state is the two prefs. */
import { useSettings } from "../../stores/settings";

export const focusOn = (): boolean => useSettings.getState().prefs.focus_mode === true;
export const typewriterOn = (): boolean => useSettings.getState().prefs.typewriter_mode === true;

export function toggleFocus(): void {
  void useSettings.getState().update({ focus_mode: !focusOn() });
}
/** Something the user asked for lies outside the document: focus mode ends. */
export function leaveFocusMode(): void {
  if (focusOn()) toggleFocus();
}
export function toggleTypewriter(): void {
  void useSettings.getState().update({ typewriter_mode: !typewriterOn() });
}

/** Call `fn` when either mode changes. Returns the unsubscribe function. */
export function onModesChange(fn: () => void): () => void {
  return useSettings.subscribe((s, p) => {
    if (s.prefs.focus_mode !== p.prefs.focus_mode || s.prefs.typewriter_mode !== p.prefs.typewriter_mode) fn();
  });
}

/** Line range [first, last] (1-based, inclusive) of the paragraph (blank-line delimited block) around `line`. */
export function paragraphLines(isBlank: (line: number) => boolean, total: number, line: number): [number, number] {
  if (isBlank(line)) return [line, line];
  let a = line;
  while (a > 1 && !isBlank(a - 1)) a--;
  let b = line;
  while (b < total && !isBlank(b + 1)) b++;
  return [a, b];
}

/** How far to scroll so that a caret at `caretTop` sits in the vertical middle of a scroller. */
export function centreDelta(caretTop: number, caretHeight: number, scrollerTop: number, scrollerHeight: number): number {
  return caretTop + caretHeight / 2 - (scrollerTop + scrollerHeight / 2);
}
