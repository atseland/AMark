/** Wires the edit policy into the app: mode lookups for open documents, audit counts for the sidebar. */
import { useDocuments } from "../../stores/documents";
import { useFolder } from "../../stores/folder";
import { frontMatterHead, refreshAllModes, refreshAuditSummary, refreshMode, scheduleAuditSummary, setMode, usePolicy } from "./store";

export function startPolicy(): () => void {
  (window as unknown as { __amarkPolicy?: unknown }).__amarkPolicy = { usePolicy, refreshAllModes, refreshAuditSummary, setMode };
  // A document's mode is looked up when it opens and again when its front matter (or path) changes.
  const seen = new Map<string, string>();
  const policyText = new Map<string, string>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const check = () => {
    const alive = new Set<string>();
    for (const d of useDocuments.getState().docs) {
      if (d.kind !== "file" || !d.path || d.status !== "ready") continue;
      alive.add(d.id);
      // The policy file itself was saved (or changed on disk): every file's mode may have moved.
      if (d.path.endsWith("/.amark/policy.toml")) {
        const before = policyText.get(d.path);
        policyText.set(d.path, d.savedText);
        if (before !== undefined && before !== d.savedText) {
          void refreshAllModes();
          scheduleAuditSummary(500);
        }
      }
      const key = `${d.path}\u0000${frontMatterHead(d.text)}`;
      if (seen.get(d.id) === key) continue;
      const first = !seen.has(d.id);
      seen.set(d.id, key);
      const t = timers.get(d.id);
      if (t) clearTimeout(t);
      const run = () => {
        timers.delete(d.id);
        const cur = useDocuments.getState().docs.find((x) => x.id === d.id);
        if (cur?.path) void refreshMode(cur.path, cur.text);
      };
      if (first) run();
      else timers.set(d.id, setTimeout(run, 350));
    }
    for (const id of [...seen.keys()]) if (!alive.has(id)) seen.delete(id);
  };
  const unDocs = useDocuments.subscribe(check);
  check();
  // The policy file may change outside AMark (git pull, an editor): look again when the window returns.
  const onFocus = () => {
    void refreshAllModes();
    scheduleAuditSummary(200);
  };
  window.addEventListener("focus", onFocus);
  let lastFolder = useFolder.getState().folder;
  const unFolder = useFolder.subscribe((s) => {
    if (s.folder !== lastFolder) {
      lastFolder = s.folder;
      void refreshAuditSummary();
    }
  });
  void refreshAuditSummary();
  return () => {
    unDocs();
    unFolder();
    window.removeEventListener("focus", onFocus);
    for (const t of timers.values()) clearTimeout(t);
  };
}
