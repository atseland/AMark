/** Turns a pasted, dropped or captured picture into something the API accepts. */
import { fitSize, MAX_IMAGE_BYTES, MAX_IMAGE_EDGE } from "./compose";
import type { ImageInput } from "./types";

export interface PendingImage extends ImageInput {
  key: string;
  bytes: number;
}

const PASS_THROUGH = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

export function dataUrl(i: Pick<ImageInput, "mime" | "data">): string {
  return `data:${i.mime};base64,${i.data}`;
}

/** Bytes of base64 text without decoding it. */
export function base64Bytes(data: string): number {
  const pad = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((data.length * 3) / 4) - pad);
}

export function base64ToBlob(data: string, mime: string): Blob {
  const bin = atob(data);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

/** `data:image/png;base64,...` into its parts, or null. */
export function parseDataUrl(url: string): { mime: string; data: string } | null {
  const m = /^data:(image\/[a-z+.-]+);base64,(.*)$/s.exec(url);
  return m ? { mime: m[1]!, data: m[2]! } : null;
}

function toBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ""));
    r.onerror = () => reject(new Error("could not read the image"));
    r.readAsDataURL(blob);
  });
}

function draw(bitmap: ImageBitmap, edge: number, mime: string, quality?: number): Promise<Blob> {
  const size = fitSize(bitmap.width, bitmap.height, edge);
  const canvas = document.createElement("canvas");
  canvas.width = size.width;
  canvas.height = size.height;
  const g = canvas.getContext("2d");
  if (!g) return Promise.reject(new Error("could not process the image"));
  // JPEG has no transparency: paint on white, not on black.
  if (mime === "image/jpeg") {
    g.fillStyle = "#fff";
    g.fillRect(0, 0, size.width, size.height);
  }
  g.drawImage(bitmap, 0, 0, size.width, size.height);
  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("could not encode the image"))), mime, quality));
}

let nextKey = 1;

/**
 * Keeps a picture that already fits (type, size, dimensions) byte for byte; otherwise scales it
 * down and re-encodes it (PNG first, then JPEG at lower quality and smaller sizes). Decoding it at
 * all also rejects files that are not really pictures.
 */
export async function prepareImage(blob: Blob, name?: string): Promise<PendingImage> {
  const bitmap = await createImageBitmap(blob).catch(() => {
    throw new Error(`${name ?? "The file"} is not a picture that can be read.`);
  });
  try {
    let out: Blob | null = PASS_THROUGH.has(blob.type) && blob.size <= MAX_IMAGE_BYTES && Math.max(bitmap.width, bitmap.height) <= MAX_IMAGE_EDGE ? blob : null;
    if (!out && blob.type !== "image/jpeg") {
      const png = await draw(bitmap, MAX_IMAGE_EDGE, "image/png");
      if (png.size <= MAX_IMAGE_BYTES) out = png;
    }
    for (let edge = MAX_IMAGE_EDGE; !out && edge >= 400; edge = Math.round(edge * 0.75)) {
      const jpg = await draw(bitmap, edge, "image/jpeg", 0.85);
      if (jpg.size <= MAX_IMAGE_BYTES) out = jpg;
    }
    if (!out) throw new Error(`${name ?? "The image"} is too large to send.`);
    return { key: `img${nextKey++}`, mime: out.type, data: await toBase64(out), bytes: out.size, ...(name ? { name } : {}) };
  } finally {
    bitmap.close();
  }
}
