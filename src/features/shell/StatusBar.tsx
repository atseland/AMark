/** The status bar: the file's path, its agent mode and why, one item about what is on screen, and the agent. */
import { useDocuments, type Doc } from "../../stores/documents";
import { useFolder } from "../../stores/folder";
import { fitOf, useLayout } from "../../stores/layout";
import { agentState, agentWords } from "../chat/agentState";
import { pendingCount } from "../chat/queue";
import { useChat } from "../chat/store";
import { shortHash } from "../review/audit";
import { useReview } from "../review/store";
import { summaryOf, summaryWords, useWaitingFiles } from "../review/toReview";
import { useProposals } from "../proposals/store";
import { useFilesView } from "../sidebar/filesView";
import { usePolicy } from "../policy/store";
import { useCitations } from "../sources/store";
import { useStatuses } from "../sources/useStatuses";
import { useVersions } from "../versions/store";
import { useCursor } from "./cursor";
import { useNoticeCount } from "./notices";
import { modeWords, pathWords, sourceWords, tokenWords } from "./statusText";

const NONE: never[] = [];

/** One item, the most telling one for what is on screen. */
function useContext(doc: Doc | undefined): string {
  const version = useVersions((s) => (doc ? s.viewing[doc.id] : undefined));
  const cursor = useCursor((s) => (doc ? s.byDoc[doc.id] : undefined));
  const tenant = useLayout((s) => fitOf(s).tenant);
  const cited = useCitations((s) => (doc ? s.byDoc[doc.id] : undefined)) ?? NONE;
  const statuses = useStatuses(tenant === "sources" ? cited : NONE);
  const audit = useReview((s) => (doc ? s.byDoc[doc.id]?.audit : null));
  const notices = useNoticeCount(doc);
  const row = useChat((s) => s.sessions.find((x) => x.id === s.activeId));
  const files = useWaitingFiles();
  // The summary across files while the Files panel shows what waits (board A13), and without a document.
  const filesTab = useLayout((s) => s.sidebarTab === "files");
  const across = useFilesView((s) => s.view === "review") && filesTab;
  const conflict = useReview((s) => !!doc && !!s.byDoc[doc.id]?.conflict);
  const unapproved = useProposals((s) => !!doc?.path && s.status[doc.path]?.state === "unapproved");
  if (version) return `Version from ${new Date(version.snapshot.inserted_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} · read only`;
  if (tenant === "sources" && statuses.length) return sourceWords(statuses.map((s) => s.status));
  if (doc?.view === "source") return cursor ? `Ln ${cursor.line}, Col ${cursor.column}` : "";
  if (audit) return [audit.head ? `HEAD ${shortHash(audit.head)}` : "", audit.reviewed ? `reviewed ${shortHash(audit.reviewed)}` : ""].filter(Boolean).join(" · ");
  if (conflict) return unapproved ? "1 conflict · not approved" : "1 conflict";
  if (files.length && (across || !doc)) return summaryWords(summaryOf(files));
  if (notices > 1) return `${notices} notices`;
  return tokenWords(row);
}

export function StatusBar() {
  const doc = useDocuments((s) => s.docs.find((d) => d.id === s.activeId));
  const folder = useFolder((s) => s.folder);
  const mode = usePolicy((s) => (doc?.path ? s.byPath[doc.path] : undefined));
  const items = useChat((s) => (s.activeId ? s.items[s.activeId] : undefined));
  const status = useChat((s) => (s.activeId ? (s.statuses[s.activeId] ?? "idle") : "idle"));
  const cli = useChat((s) => s.cli);
  const requests = useChat((s) => pendingCount(s.pending));
  const context = useContext(doc);
  const agent = agentWords(agentState({ items, status, requests, cli }));
  return (
    <footer aria-label="Status bar" className="flex h-[var(--status-h)] shrink-0 items-center gap-4 border-t border-line bg-surface px-3 text-[12px] whitespace-nowrap text-faint">
      {doc && (
        <span className="min-w-0 shrink truncate font-mono" title={doc.path ?? undefined} data-testid="status-path">
          {pathWords(doc, folder)}
        </span>
      )}
      {doc?.kind === "file" && (
        <span className="min-w-0 shrink-[2] truncate" data-testid="status-mode">
          {modeWords(mode)}
        </span>
      )}
      <span className="flex-1" />
      {context && (
        <span className="min-w-0 shrink-[3] truncate" data-testid="status-context">
          {context}
        </span>
      )}
      <span className="shrink-0" data-testid="status-agent">
        Agent: {agent}
      </span>
    </footer>
  );
}
