export function basename(p: string): string {
  const i = p.lastIndexOf("/");
  return i < 0 ? p : p.slice(i + 1);
}

export function dirname(p: string): string {
  const i = p.lastIndexOf("/");
  return i <= 0 ? (i === 0 ? "/" : ".") : p.slice(0, i);
}

export function join(dir: string, name: string): string {
  return dir.endsWith("/") ? dir + name : `${dir}/${name}`;
}

export function isMarkdownPath(p: string): boolean {
  return /\.(md|markdown)$/i.test(p);
}

export function stripExt(name: string): string {
  return name.replace(/\.[^./]+$/, "");
}

/** True when `path` equals `root` or lies below it. */
export function isInside(root: string, path: string): boolean {
  return path === root || path.startsWith(root.endsWith("/") ? root : root + "/");
}

/** Rewrites `path` when `from` was renamed to `to` (handles folders moving with their children). */
export function remapPath(path: string, from: string, to: string): string {
  if (path === from) return to;
  if (path.startsWith(from + "/")) return to + path.slice(from.length);
  return path;
}

/** First meaningful line of Markdown as a short title, or "Untitled". */
export function titleFromMarkdown(text: string): string {
  for (const raw of text.split("\n")) {
    const line = raw.replace(/^\s{0,3}(#{1,6}\s+|[-*+>]\s+|\d+[.)]\s+)*/, "").replace(/[*_`~[\]]/g, "").trim();
    if (line) return line.length > 28 ? line.slice(0, 27) + "…" : line;
  }
  return "Untitled";
}

export function fileNameFromTitle(title: string): string {
  const safe = title.replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim().replace(/…$/, "");
  return (safe || "Untitled") + ".md";
}
