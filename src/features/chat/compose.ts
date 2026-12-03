/** Pure helpers of the chat composer and header: limits, attachments, retry, folders, drops. */
import type { EditorSelection } from "../editor/formatCommands";
import type { Attachment, ChatItem, SessionStatus } from "./types";

/** Mirrors the limits in `src-tauri/src/agent/message.rs`. */
export const MAX_IMAGE_BYTES = 3_750_000;
export const MAX_IMAGES = 8;
export const MAX_TOTAL_IMAGE_BYTES = 18_000_000;
export const MAX_ATTACHMENTS = 8;
export const MAX_ATTACHMENT_CHARS = 100_000;
/** Longer edge of a sent image: larger pictures are scaled down by the API anyway. */
export const MAX_IMAGE_EDGE = 2000;

/** The size to draw an image at so its longer edge is at most `max` (never scaled up). */
export function fitSize(width: number, height: number, max: number): { width: number; height: number } {
  const k = Math.min(1, max / Math.max(width, height, 1));
  return { width: Math.max(1, Math.round(width * k)), height: Math.max(1, Math.round(height * k)) };
}

/** Why one more image of `bytes` cannot be added, or null. */
export function imageLimitError(current: Array<{ bytes: number }>, bytes: number): string | null {
  if (current.length >= MAX_IMAGES) return `At most ${MAX_IMAGES} images per message.`;
  if (current.reduce((n, i) => n + i.bytes, 0) + bytes > MAX_TOTAL_IMAGE_BYTES) return "The images of one message are too large together.";
  return null;
}

/**
 * Files to attach from a paste. Text that is more than the file names wins (copying from a word
 * processor puts both a picture and the words on the clipboard).
 */
export function pastedImages(files: File[], text: string): File[] {
  const images = files.filter((f) => f.type.startsWith("image/"));
  const rest = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !images.some((f) => f.name && l.endsWith(f.name)));
  return rest.length === 0 ? images : [];
}

export const IMAGE_PATH = /\.(png|jpe?g|gif|webp)$/i;

export function baseName(path: string): string {
  return path.replace(/\/+$/, "").split("/").pop() || path;
}

/** The editor selection as an attachment; null when nothing is selected. */
export function selectionAttachment(title: string, s: EditorSelection): Attachment | null {
  if (!s.text.trim()) return null;
  let where = "selection";
  if (s.fromLine !== undefined && s.toLine !== undefined) {
    where = s.fromLine === s.toLine ? `line ${s.fromLine}` : `lines ${s.fromLine}-${s.toLine}`;
  }
  return { label: `${title}, ${where}`, text: s.text };
}

/**
 * Offer "Retry" when the last message did not get a finished answer: it ended in an error or a stop,
 * or nothing came back at all (the app quit in the middle of the turn).
 */
export function canRetry(items: ChatItem[], status: SessionStatus): boolean {
  if (status !== "idle") return false;
  let last = -1;
  items.forEach((i, n) => {
    if (i.kind === "user") last = n;
  });
  if (last < 0) return false;
  const after = items.slice(last + 1);
  return after.length === 0 || after.some((i) => i.kind === "error" || (i.kind === "notice" && i.status === "stopped") || (i.kind === "tool" && i.status === "interrupted"));
}

/** Short name of a chat's working folder: its last segment, "Home" for a user's home folder. */
export function folderName(path: string): string {
  const p = path.replace(/\/+$/, "");
  return /^\/(Users|home)\/[^/]+$/.test(p) ? "Home" : baseName(p || "/");
}

/** The folder to offer a new chat in: the open folder, when the shown chat works somewhere else. */
export function newChatOffer(chatCwd: string | undefined, openFolder: string | null): string | null {
  if (!chatCwd || !openFolder) return null;
  const trim = (p: string) => p.replace(/(?!^)\/+$/, "");
  return trim(chatCwd) === trim(openFolder) ? null : openFolder;
}

/**
 * Is a file drop over `rect`? On macOS the window reports drop positions in view points, which are
 * CSS pixels times the webview zoom.
 */
export function dropIsInside(position: { x: number; y: number }, zoom: number, rect: { left: number; top: number; right: number; bottom: number }): boolean {
  const x = position.x / (zoom || 1);
  const y = position.y / (zoom || 1);
  return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
}
