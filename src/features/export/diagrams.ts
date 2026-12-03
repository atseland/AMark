/**
 * Mermaid diagrams in an export: each fenced diagram is drawn in the webview (light theme, white
 * background), rasterised to PNG and handed to the export as a staged picture the Markdown refers to
 * by file name. A diagram that does not render stays a code block and is reported.
 */
import { findMermaidFences, renderMermaid, svgToPng } from "../diagrams/mermaid";

export interface StagedImage {
  name: string;
  data: string;
}

function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export async function stageDiagrams(markdown: string): Promise<{ markdown: string; images: StagedImage[]; warnings: string[] }> {
  const fences = findMermaidFences(markdown);
  if (fences.length === 0) return { markdown, images: [], warnings: [] };
  const images: StagedImage[] = [];
  const warnings: string[] = [];
  let out = "";
  let pos = 0;
  let n = 0;
  for (const f of fences) {
    out += markdown.slice(pos, f.from);
    pos = f.to;
    const r = await renderMermaid(f.source, "light");
    if (!r.ok) {
      warnings.push(`A Mermaid diagram was left as code: ${r.error.split("\n")[0]}`);
      out += markdown.slice(f.from, f.to);
      continue;
    }
    try {
      const png = await svgToPng(r.svg, 2);
      const name = `amark-diagram-${++n}.png`;
      images.push({ name, data: toBase64(png) });
      out += `![Diagram ${n}](${name})`;
    } catch (e) {
      warnings.push(`A Mermaid diagram was left as code: ${e instanceof Error ? e.message : String(e)}`);
      out += markdown.slice(f.from, f.to);
    }
  }
  return { markdown: out + markdown.slice(pos), images, warnings };
}
