/** What is waiting in the composer to go with the next message, and how it gets there. */
import { open } from "@tauri-apps/plugin-dialog";
import { create } from "zustand";
import { agentIpc, browserIpc, errorMessage } from "../../lib/ipc";
import { activeDoc, docTitle } from "../../stores/documents";
import { useSettings } from "../../stores/settings";
import { useUi } from "../../stores/ui";
import { getEditor } from "../editor/formatCommands";
import { baseName, dropIsInside, IMAGE_PATH, imageLimitError, MAX_ATTACHMENT_CHARS, MAX_ATTACHMENTS, selectionAttachment } from "./compose";
import { base64ToBlob, parseDataUrl, prepareImage, type PendingImage } from "./images";
import type { Attachment } from "./types";

export type PendingAttachment = Attachment & { key: string };

/** A message another part of the app wrote for the user to read and send. */
export interface Prefill {
  text: string;
  /** Lines that tell this message from others; all of them in a sent message means it went. */
  marks: string[];
  sent: () => void;
}

interface ComposerState {
  /** What is being written, kept here so that it moves between the agent line and the pane. */
  draft: string;
  setDraft: (draft: string) => void;
  images: PendingImage[];
  attachments: PendingAttachment[];
  addImages: (sources: Array<{ blob: Blob; name?: string }>) => Promise<void>;
  /** Image files dropped on the chat (paths, as the window reports drops). */
  addImagePaths: (paths: string[]) => Promise<void>;
  attachScreenshot: () => Promise<void>;
  /** Asks for image files and attaches them. */
  pickImages: () => Promise<void>;
  /** The composer is asked to take the focus (it may not be on screen yet). */
  focusWanted: boolean;
  focus: () => void;
  /** Messages on their way into the message box; the composer takes them when it is on screen. */
  incoming: Prefill[];
  /** Messages put in the box and not sent yet. */
  drafted: Prefill[];
  /** Puts a message in the box. Nothing is sent: that is the user's to do. */
  prefill: (message: Prefill) => void;
  /** The composer took `incoming`. */
  accept: () => void;
  /** The user sent `text`. */
  noteSent: (text: string) => void;
  attachSelection: () => void;
  removeImage: (key: string) => void;
  removeAttachment: (key: string) => void;
  /** Empties the composer and returns what was in it. */
  take: () => { images: PendingImage[]; attachments: PendingAttachment[] };
  /** Puts back what `take` returned, when the message could not be sent. */
  restore: (was: { images: PendingImage[]; attachments: PendingAttachment[] }) => void;
}

const fail = (message: string) => useUi.getState().notify(message, "error");

let nextKey = 1;

export const useComposer = create<ComposerState>((set, get) => ({
  draft: "",
  setDraft: (draft) => set({ draft }),
  images: [],
  attachments: [],

  addImages: async (sources) => {
    for (const { blob, name } of sources) {
      try {
        const image = await prepareImage(blob, name);
        const why = imageLimitError(get().images, image.bytes);
        if (why) return fail(why);
        set((s) => ({ images: [...s.images, image] }));
      } catch (e) {
        fail(errorMessage(e));
      }
    }
  },

  addImagePaths: async (paths) => {
    for (const path of paths) {
      try {
        const f = await agentIpc.readImageFile(path);
        await get().addImages([{ blob: base64ToBlob(f.data, f.mime), name: f.name }]);
      } catch (e) {
        fail(`Could not attach ${baseName(path)}: ${errorMessage(e)}`);
      }
    }
  },

  pickImages: async () => {
    try {
      const picked = await open({ multiple: true, title: "Attach images", filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "gif", "webp"] }] });
      if (picked) await get().addImagePaths(Array.isArray(picked) ? picked : [picked]);
    } catch (e) {
      fail(`Could not attach an image: ${errorMessage(e)}`);
    }
  },

  focusWanted: false,
  focus: () => set({ focusWanted: true }),

  incoming: [],
  drafted: [],
  prefill: (message) => {
    const key = message.marks.join("\n");
    const other = (m: Prefill) => m.marks.join("\n") !== key;
    set((s) => ({ incoming: [...s.incoming.filter(other), message], drafted: [...s.drafted.filter(other), message] }));
  },
  accept: () => set({ incoming: [] }),
  noteSent: (text) => {
    const went = get().drafted.filter((m) => m.marks.every((line) => text.includes(line)));
    if (!went.length) return;
    set((s) => ({ drafted: s.drafted.filter((m) => !went.includes(m)) }));
    for (const m of went) m.sent();
  },

  attachScreenshot: async () => {
    try {
      const shot = parseDataUrl(await browserIpc.snapshotImage());
      if (!shot) throw new Error("the screenshot was empty");
      await get().addImages([{ blob: base64ToBlob(shot.data, shot.mime), name: "Browser screenshot" }]);
    } catch (e) {
      fail(`No browser screenshot: ${errorMessage(e)}. Open a page in the browser panel first.`);
    }
  },

  attachSelection: () => {
    const d = activeDoc();
    const editor = d && getEditor(d.id, d.view);
    if (!d || !editor) return fail("Open a document and select some text first.");
    const a = selectionAttachment(docTitle(d), editor.getSelection());
    if (!a) return fail("Nothing is selected in the editor.");
    const list = get().attachments;
    if (list.some((x) => x.label === a.label && x.text === a.text)) return;
    if (list.length >= MAX_ATTACHMENTS) return fail(`At most ${MAX_ATTACHMENTS} attachments per message.`);
    if (list.reduce((n, x) => n + x.text.length, 0) + a.text.length > MAX_ATTACHMENT_CHARS) return fail("The selected text is too long to attach. Ask the agent to read the file instead.");
    set({ attachments: [...list, { ...a, key: `att${nextKey++}` }] });
  },

  removeImage: (key) => set((s) => ({ images: s.images.filter((i) => i.key !== key) })),
  removeAttachment: (key) => set((s) => ({ attachments: s.attachments.filter((a) => a.key !== key) })),

  take: () => {
    const was = { images: get().images, attachments: get().attachments };
    set({ images: [], attachments: [] });
    return was;
  },
  restore: (was) => set((s) => ({ images: [...was.images, ...s.images], attachments: [...was.attachments, ...s.attachments] })),
}));

/** The message box's text with `incoming` added below what is there; one already there is not repeated. */
export function withPrefill(now: string, incoming: readonly Prefill[]): string {
  return incoming.reduce((text, m) => {
    if (m.marks.every((line) => text.includes(line))) return text;
    return text.trim() ? `${text.trimEnd()}\n\n${m.text}` : m.text;
  }, now);
}

/**
 * File drops reach the window as paths and a position. Images dropped on the chat go to the
 * composer; the paths it did not take are returned for the window to handle as usual.
 */
export function takeChatDrop(paths: string[], position: { x: number; y: number }): string[] {
  // The chat in the pane, or the agent line under the document.
  const zoom = useSettings.getState().prefs.zoom ?? 1;
  const onChat = [...document.querySelectorAll('[data-testid="chat-panel"], [data-testid="agent-line"]')].some((el) => dropIsInside(position, zoom, el.getBoundingClientRect()));
  if (!onChat) return paths;
  const images = paths.filter((p) => IMAGE_PATH.test(p));
  if (images.length > 0) void useComposer.getState().addImagePaths(images);
  return paths.filter((p) => !IMAGE_PATH.test(p));
}
