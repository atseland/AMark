/** What a link in a document points at, and which link is at a place in the source (pure). */
import type { Heading } from "../outline/headings";
import { parseMarkdown, splitFrontMatter } from "../editor/fidelity";
import { dirname, isInside, isMarkdownPath, join } from "../../lib/paths";

export type LinkTarget =
  /** `#slug` in the same document. */
  | { kind: "anchor"; slug: string }
  /** Another Markdown file, optionally at a heading. */
  | { kind: "document"; path: string; slug: string | null }
  /** A relative file link in a draft: there is no folder to resolve it against. */
  | { kind: "unsaved" }
  /** Web addresses, mail, other file types: not followed here. */
  | { kind: "other" };

function decode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s; // a stray % is part of the name
  }
}

/** Resolves `.` and `..` in an absolute path. */
function normalise(path: string): string {
  const out: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return "/" + out.join("/");
}

/**
 * `from` is the path of the document the link is in (null for a draft). A path that starts with `/`
 * means the open folder's root (as in a repository) when the document is inside that folder, else
 * the file system's.
 */
export function resolveLink(href: string, from: string | null, folder: string | null): LinkTarget {
  const h = href.trim();
  if (h === "" || /^[a-z][a-z0-9+.-]*:/i.test(h) || h.startsWith("//")) return { kind: "other" };
  const hash = h.indexOf("#");
  const slug = hash < 0 ? null : decode(h.slice(hash + 1));
  const file = decode((hash < 0 ? h : h.slice(0, hash)).split("?")[0]!);
  if (file === "") return slug === null ? { kind: "other" } : { kind: "anchor", slug };
  if (!isMarkdownPath(file)) return { kind: "other" };
  let path: string;
  if (file.startsWith("/")) {
    path = folder && from && isInside(folder, from) ? join(folder, file.slice(1)) : file;
  } else {
    if (!from) return { kind: "unsaved" };
    path = join(dirname(from), file);
  }
  return { kind: "document", path: normalise(path), slug };
}

export function isFollowable(href: string): boolean {
  // Only the shape matters here: any path stands in for the document.
  return resolveLink(href, "/doc.md", null).kind !== "other";
}

/** Index of the heading a fragment names: the exact slug, else ignoring case. -1 when there is none. */
export function findSlug(headings: Heading[], fragment: string): number {
  const exact = headings.findIndex((h) => h.slug === fragment);
  if (exact >= 0) return exact;
  const want = fragment.toLowerCase();
  return headings.findIndex((h) => h.slug === want);
}

interface Node {
  type: string;
  url?: string;
  identifier?: string;
  children?: Node[];
  position?: { start: { offset?: number }; end: { offset?: number } };
}

/** The address of the Markdown link at `offset` of the source text (inline, reference style or autolink), or null. */
export function linkAt(text: string, offset: number): string | null {
  const { front, body } = splitFrontMatter(text);
  const at = offset - front.length;
  if (at < 0) return null;
  const definitions = new Map<string, string>();
  let hit: Node | null = null;
  const visit = (n: Node) => {
    if (n.type === "definition" && n.identifier !== undefined && !definitions.has(n.identifier)) definitions.set(n.identifier, n.url ?? "");
    const from = n.position?.start.offset;
    const to = n.position?.end.offset;
    if ((n.type === "link" || n.type === "linkReference" || n.type === "definition") && from !== undefined && to !== undefined && from <= at && at < to) hit = n;
    n.children?.forEach(visit);
  };
  visit(parseMarkdown(body) as unknown as Node);
  const found = hit as Node | null;
  if (!found) return null;
  return found.type === "linkReference" ? (definitions.get(found.identifier ?? "") ?? null) : (found.url ?? null);
}
