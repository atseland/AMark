/** Pasting text that begins with front matter: keep it, strip it, or ask (pref `paste_front_matter_mode`). */
import { create } from "zustand";
import { useSettings } from "../../stores/settings";
import { hasFrontMatter, stripFrontMatter } from "./yaml";

export type PasteChoice = "keep" | "strip";

interface PromptState {
  open: boolean;
  preview: string;
  resolve: ((c: PasteChoice | null) => void) | null;
}

export const usePastePrompt = create<PromptState>(() => ({ open: false, preview: "", resolve: null }));

/** Shows the question and resolves with the choice (null: cancelled). `remember` stores the answer as the pref. */
export function askPasteFrontMatter(text: string): Promise<PasteChoice | null> {
  return new Promise((resolve) => {
    const prev = usePastePrompt.getState().resolve;
    prev?.(null);
    usePastePrompt.setState({ open: true, preview: text.split("\n").slice(0, 8).join("\n"), resolve });
  });
}

export function answerPastePrompt(choice: PasteChoice | null, remember: boolean): void {
  const { resolve } = usePastePrompt.getState();
  usePastePrompt.setState({ open: false, resolve: null });
  if (choice && remember) void useSettings.getState().update({ paste_front_matter_mode: choice });
  resolve?.(choice);
}

/**
 * Decides what to paste. Returns the text to paste, or null when the paste was cancelled, or
 * `undefined` when the paste needs no special handling (no front matter in it, or mode keep).
 */
export async function resolveFrontMatterPaste(text: string): Promise<string | null | undefined> {
  if (!hasFrontMatter(text)) return undefined;
  const mode = useSettings.getState().prefs.paste_front_matter_mode ?? "ask";
  if (mode === "keep") return undefined;
  if (mode === "strip") return stripFrontMatter(text);
  const choice = await askPasteFrontMatter(text);
  if (choice === null) return null;
  return choice === "strip" ? stripFrontMatter(text) : text;
}
