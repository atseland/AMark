/**
 * Formatted view: pasting or dropping image files goes through Milkdown's upload plugin (it shows
 * "Upload in progress..." at the drop position); only the uploader is ours. The default one embeds
 * the picture as a base64 `data:` URL; this one writes the file beside the document and inserts a
 * relative link.
 */
import type { Ctx } from "@milkdown/kit/ctx";
import type { Node } from "@milkdown/kit/prose/model";
import { uploadConfig } from "@milkdown/kit/plugin/upload";
import { imageFilesOf, saveImageFiles } from "./insert";

export function configureImageUpload(ctx: Ctx, docId: string): void {
  ctx.update(uploadConfig.key, (prev) => ({
    ...prev,
    uploader: async (files, schema) => {
      const type = schema.nodes["image-block"] ?? schema.nodes["image"];
      if (!type) return [];
      const list = imageFilesOf({ files } as unknown as DataTransfer);
      const saved = await saveImageFiles(docId, list);
      return saved.map((s) => type.createAndFill({ src: s.link, alt: s.alt }) as Node);
    },
  }));
}
