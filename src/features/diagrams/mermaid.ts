/**
 * Mermaid diagrams. The library is large, so it is loaded the first time a diagram is drawn. Labels
 * are plain SVG text (no `foreignObject`), which keeps the drawing independent of the page's CSS,
 * lets it be rasterised for export, and keeps the sanitiser of the code block preview happy.
 */
import type { Nodes } from "mdast";
import { parseMarkdown } from "../editor/fidelity";
import { themeVariables } from "./theme";

export type Theme = "light" | "dark";
export type DiagramResult = { ok: true; svg: string } | { ok: false; error: string };

type Mermaid = (typeof import("mermaid"))["default"];
let lib: Promise<Mermaid> | null = null;
let counter = 0;
/** Mermaid keeps global state: renders run one at a time, in the order they were asked for. */
let chain: Promise<unknown> = Promise.resolve();
const cache = new Map<string, DiagramResult>();
const CACHE_MAX = 80;

function load(): Promise<Mermaid> {
  lib ??= import("mermaid").then((m) => m.default);
  return lib;
}

export function currentTheme(): Theme {
  return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}

export function renderMermaid(source: string, theme: Theme = currentTheme()): Promise<DiagramResult> {
  const key = `${theme}\u0000${source}`;
  const hit = cache.get(key);
  if (hit) return Promise.resolve(hit);
  const run = chain.then(async (): Promise<DiagramResult> => {
    try {
      const mermaid = await load();
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: "strict",
        theme: "base",
        themeVariables: themeVariables(theme),
        suppressErrorRendering: true,
        htmlLabels: false,
        flowchart: { htmlLabels: false },
        fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Helvetica Neue', sans-serif",
      });
      const { svg } = await mermaid.render(`amark-mmd-${++counter}`, source);
      return { ok: true, svg };
    } catch (e) {
      document.querySelectorAll('[id^="damark-mmd-"]').forEach((n) => n.remove());
      const msg = e instanceof Error ? e.message : String(e);
      return { ok: false, error: msg.replace(/\s+\n/g, "\n").trim().slice(0, 600) };
    }
  });
  chain = run.catch(() => undefined);
  return run.then((r) => {
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
    cache.set(key, r);
    return r;
  });
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** HTML for the code block preview: the drawing, or an inline error that keeps the source visible. */
export function previewHtml(r: DiagramResult): string {
  if (r.ok) return `<div class="amark-diagram">${r.svg}</div>`;
  return `<div class="amark-diagram-error"><strong>Diagram error</strong><pre>${esc(r.error)}</pre><span>Click to edit the source.</span></div>`;
}

/** Fenced mermaid blocks of a Markdown document (for export), from a real parse. Offsets are into `markdown`. */
export function findMermaidFences(markdown: string): Array<{ from: number; to: number; source: string }> {
  const out: Array<{ from: number; to: number; source: string }> = [];
  const visit = (n: Nodes) => {
    if (n.type === "code" && (n.lang ?? "").toLowerCase() === "mermaid" && n.position) {
      out.push({ from: n.position.start.offset!, to: n.position.end.offset!, source: n.value });
    } else if ("children" in n) for (const c of n.children) visit(c as Nodes);
  };
  visit(parseMarkdown(markdown));
  return out;
}

/** Rasterise an SVG string to PNG bytes (white background unless `transparent`), `scale` times its natural size. */
export async function svgToPng(svg: string, scale = 2): Promise<Uint8Array> {
  const doc = new DOMParser().parseFromString(svg, "image/svg+xml");
  const el = doc.documentElement;
  let w = parseFloat(el.getAttribute("width") ?? "");
  let h = parseFloat(el.getAttribute("height") ?? "");
  const vb = (el.getAttribute("viewBox") ?? "").split(/[\s,]+/).map(Number);
  if ((!w || !h || el.getAttribute("width")?.endsWith("%")) && vb.length === 4 && vb[2]! > 0) {
    w = vb[2]!;
    h = vb[3]!;
  }
  if (!w || !h) throw new Error("the diagram has no size");
  el.setAttribute("width", String(w));
  el.setAttribute("height", String(h));
  if (!el.getAttribute("xmlns")) el.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  const xml = new XMLSerializer().serializeToString(el);
  const url = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(xml)}`;
  const img = new Image();
  await new Promise<void>((res, rej) => {
    img.onload = () => res();
    img.onerror = () => rej(new Error("the diagram could not be drawn"));
    img.src = url;
  });
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(w * scale);
  canvas.height = Math.ceil(h * scale);
  const g = canvas.getContext("2d");
  if (!g) throw new Error("no canvas");
  g.fillStyle = "#ffffff";
  g.fillRect(0, 0, canvas.width, canvas.height);
  g.drawImage(img, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, "image/png"));
  if (!blob) throw new Error("PNG encoding failed");
  return new Uint8Array(await blob.arrayBuffer());
}
