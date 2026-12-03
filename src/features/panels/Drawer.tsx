import { useEffect, useMemo, useRef, useState } from "react";
import { Icon, type IconName } from "../../components/Icon";
import { InlineConfirm } from "../../components/InlineConfirm";
import { below, useElementWidth } from "../../components/useElementWidth";
import { useTabStrip } from "../../components/useTabStrip";
import { useLayout, type DrawerTab } from "../../stores/layout";
import { useDocuments, type Doc } from "../../stores/documents";
import { useUi } from "../../stores/ui";
import { errorMessage, reviewIpc, type SnapshotMeta } from "../../lib/ipc";
import { dirname } from "../../lib/paths";
import { useReview, type DocReview } from "../review/store";
import { focusChange, hasOutsideText } from "../review/service";
import { accept, acceptEverything, changeWord, DECIDE_IN_BANNER, reject, setRejectReason, useRejectReason } from "../review/decide";
import { keyHint } from "../review/Banners";
import { revealChange } from "../review/reveal";
import { changeParts, originClass, originHint, originLabel, splitCoauthors } from "../review/words";
import { deleteVersion, loadVersions, renameVersion, restoreVersion, saveVersion, setBaselineFromVersion, showVersion, useVersions, versionLabel } from "../versions/store";
import { GitHistory } from "../git/GitHistory";
import { GitFile } from "../git/GitFile";
import { GitOffLine } from "../git/GitOffLine";
import { BaselinePicker } from "../git/BaselinePicker";
import { trustRepo } from "../git/store";
import { commitByline, EARLIER, type AuditCommit } from "../review/audit";
import { markReviewed, refreshAudit } from "../review/auditService";
import type { Attribution, Change } from "../review/changes";
import { ProposalsSection } from "../proposals/ProposalsSection";
import { folderCounts, useProposals } from "../proposals/store";
import { useFolder } from "../../stores/folder";
import { SourcesTab } from "../sources/SourcesTab";
import { needsAttention, statusOf, useSources } from "../sources/status";
import { useCitations } from "../sources/store";
import { labelNumbers, readableCitations } from "../sources/readable";
import { legacyReasonFor, loadReasons, reasonForEdits, useReasons } from "../review/reasons";

const TABS: Array<{ id: DrawerTab; label: string }> = [
  { id: "versions", label: "Versions" },
  { id: "review", label: "Review" },
  { id: "sources", label: "Sources" },
];

function fail(e: unknown) {
  useUi.getState().notify(errorMessage(e), "error");
}

function VersionRow({ docId, path, m, isBaseline }: { docId: string; path: string; m: SnapshotMeta; isBaseline: boolean }) {
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [name, setName] = useState(m.name ?? "");
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (editing) input.current?.select();
  }, [editing]);
  const commit = () => {
    setEditing(false);
    if ((m.name ?? "") !== name.trim()) void renameVersion(path, m.id, name).catch(fail);
  };
  const when = new Date(m.inserted_at);
  const time = `${when.toLocaleDateString()} ${when.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
  return (
    <div className="group border-b border-line px-3 py-2" data-testid="version-row" data-version-id={m.id}>
      <div className="flex items-baseline gap-2">
        {editing ? (
          <input
            ref={input}
            value={name}
            aria-label="Version name"
            onChange={(e) => setName(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === "Enter") commit();
              if (e.key === "Escape") setEditing(false);
            }}
            placeholder="Name this version"
            className="min-w-0 flex-1 rounded border border-accent bg-bg px-1 text-[12.5px] outline-none"
          />
        ) : (
          <button className="min-w-0 flex-1 truncate text-left text-[12.5px] font-medium text-fg hover:underline" title={versionLabel(m)} onClick={() => void showVersion(docId, m.id).catch(fail)}>
            {versionLabel(m)}
          </button>
        )}
        {isBaseline && <span className="shrink-0 rounded bg-selected px-1 text-[10.5px] text-accent">compared with</span>}
      </div>
      <div className="text-[11px] text-faint">
        {time}
        {/* A named copy still says why it was made. */}
        {m.name && m.cause !== "manual" ? ` · ${versionLabel({ ...m, name: null })}` : ""} · {(m.size / 1024).toFixed(1)} KB
      </div>
      {deleting ? (
        <InlineConfirm
          testId="version-delete-confirm"
          question={`Delete “${versionLabel(m)}” from ${time}? This cannot be undone.`}
          confirm="Delete version"
          onCancel={() => setDeleting(false)}
          onConfirm={() => {
            setDeleting(false);
            void deleteVersion(path, m.id).then(() => useUi.getState().notify("Version deleted."), fail);
          }}
        />
      ) : (
        <div className="mt-1 flex flex-wrap gap-1 text-[11.5px] text-muted group-hover:text-fg">
          <button className="rounded px-1.5 hover:bg-hover" onClick={() => void showVersion(docId, m.id).catch(fail)}>
            View
          </button>
          <button
            className="rounded px-1.5 hover:bg-hover"
            title="Put this text back (the current text is saved as a version first)"
            onClick={() => void restoreVersion(docId, m.id).then(() => useUi.getState().notify("Version restored (undo with ⌘Z)"), fail)}
          >
            Restore
          </button>
          <button className="rounded px-1.5 hover:bg-hover" onClick={() => setEditing(true)}>
            Rename
          </button>
          <button
            className="rounded px-1.5 hover:bg-hover"
            title="Review the changes since this version"
            onClick={() =>
              void reviewIpc.snapshotGet(m.id).then((s) => {
                setBaselineFromVersion(docId, { id: s.id, name: s.name, content: s.content });
                useUi.getState().notify("The review now compares with this version.");
              }, fail)
            }
          >
            Compare with this
          </button>
          {/* Apart from the others: the one action here that cannot be taken back. */}
          <button className="ml-auto rounded px-1.5 text-danger hover:bg-hover" data-testid="version-delete" onClick={() => setDeleting(true)}>
            Delete…
          </button>
        </div>
      )}
    </div>
  );
}

function VersionsTab() {
  const doc = useDocuments((s) => s.docs.find((d) => d.id === s.activeId));
  const path = doc?.kind === "file" ? doc.path : null;
  const list = useVersions((s) => (path ? s.byPath[path] : undefined));
  const review = useReview((s) => (doc ? s.byDoc[doc.id] : undefined));
  const [name, setName] = useState("");
  useEffect(() => {
    if (path) void loadVersions(path).catch(() => undefined);
  }, [path, doc?.savedText]);
  if (!doc || !path)
    return <Empty>{doc ? "Save this draft as a file to keep versions." : "Open a document to see its versions."}</Empty>;
  const save = () => {
    void saveVersion(doc.id, name).then(() => {
      setName("");
      useUi.getState().notify("Version saved");
    }, fail);
  };
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex gap-1 border-b border-line p-2">
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && save()}
          placeholder="Name (optional)"
          className="min-w-0 flex-1 rounded border border-control bg-bg px-2 py-0.5 text-[12.5px] outline-none focus:border-accent"
        />
        <button className="rounded bg-primary px-2 py-0.5 text-[12px] text-primary-fg" onClick={save} title="Save a version (⌘S)">
          Save version
        </button>
      </div>
      <GitOffLine path={path} />
      <div className="min-h-0 flex-1 overflow-auto">
        {list && list.length === 0 && <Empty>No versions yet. ⌘S saves one; the file itself saves as you type.</Empty>}
        {list?.map((m) => (
          <VersionRow key={m.id} docId={doc.id} path={path} m={m} isBaseline={review?.origin.kind === "version" && review.origin.ref === String(m.id)} />
        ))}
        <GitFile docId={doc.id} path={path} />
        <GitHistory docId={doc.id} path={path} />
      </div>
    </div>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return <div className="flex flex-1 items-center justify-center p-6 text-center text-[12.5px] text-faint">{children}</div>;
}

function CommitLine({ c }: { c: AuditCommit }) {
  if (c.hash === EARLIER) return <div className="truncate text-[11px] text-faint">{c.subject}</div>;
  const who = splitCoauthors(c.coauthors);
  return (
    <div className="min-w-0 text-[11px] leading-snug" data-testid="audit-commit" title={`${c.short} ${c.subject}\n${commitByline(c)}\n${c.date}`}>
      <div className="flex min-w-0 gap-1.5">
        <span className="shrink-0 font-mono text-faint">{c.short}</span>
        <span className="min-w-0 truncate text-muted">{commitByline({ ...c, coauthors: who.people })}</span>
        {who.agents.length > 0 && <span className="rv-badge rv-badge-agent shrink-0">with {who.agents.join(", ")}</span>}
      </div>
      <div className="truncate pl-0 text-faint">{c.subject}</div>
    </div>
  );
}

/** Who wrote a change in audit mode: the commits (newest last) and/or the working tree. */
function Attribution({ a, commits }: { a: Attribution; commits: AuditCommit[] }) {
  const named = a.commits.map((h) => commits.find((c) => c.hash === h)).filter((c): c is AuditCommit => !!c);
  const shown = named.slice(-3);
  return (
    <div className="mt-1 space-y-0.5" data-testid="audit-attribution">
      {named.length > shown.length && <div className="text-[11px] text-faint">+{named.length - shown.length} earlier commit{named.length - shown.length === 1 ? "" : "s"}</div>}
      {shown.map((c) => (
        <CommitLine key={c.hash} c={c} />
      ))}
      {a.uncommitted && <div className="text-[11px] text-muted">Not committed yet (only in the file)</div>}
    </div>
  );
}

function AuditHeader({ docId }: { docId: string }) {
  const review = useReview((s) => s.byDoc[docId]);
  const a = review?.audit;
  if (!a) return null;
  const authors = [...new Set(a.commits.filter((c) => c.hash !== EARLIER && !c.own).flatMap((c) => [c.author, ...c.coauthors]))];
  const n = a.totalCommits;
  return (
    <div className="mt-1.5 text-[12px]" data-testid="audit-header">
      <div className="text-muted">
        {n === 0 ? "No new commits since you last reviewed." : `${n} new commit${n === 1 ? "" : "s"} since you last reviewed`}
        {n > 0 && authors.length > 0 && <span className="text-faint"> · {authors.slice(0, 4).join(", ")}{authors.length > 4 ? "…" : ""}</span>}
      </div>
      <div className="mt-1 flex flex-wrap gap-1">
        <button
          className="rounded border border-control px-2 py-0.5 text-[12px] hover:bg-hover"
          data-testid="audit-mark-reviewed"
          title="Everything up to the last commit counts as reviewed. Changes that are not committed stay pending."
          onClick={() => void markReviewed(docId).then((moved) => moved && useUi.getState().notify("Everything committed is marked as reviewed."), fail)}
        >
          Mark everything committed as reviewed
        </button>
      </div>
    </div>
  );
}

/** Why the agent made this change (its `reason`), kept in AMark and never written into the file. */
function AgentReason({ path, oldText, newText, editIds }: { path: string; oldText: string; newText: string; editIds?: string[] }) {
  const byPath = useReasons((s) => s.byPath);
  useEffect(() => {
    void loadReasons(path);
  }, [path]);
  const reason = editIds?.length ? reasonForEdits(path, editIds, byPath) : legacyReasonFor(path, oldText, newText);
  if (!reason) return null;
  return (
    <div className="mt-1 text-[11.5px] leading-snug text-muted" data-testid="agent-reason" title="The agent's reason for this change">
      Reason: {reason}
    </div>
  );
}

/** What the colours and underlines in the text mean. */
function Legend() {
  return (
    <div className="mt-1.5 flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5 text-[11px] text-muted" data-testid="review-legend" aria-label="Colours of changes in the text">
      <span className="am-ins am-ins-app" title={originHint({ origin: "in-app" })}>You</span>
      <span className="am-ins am-ins-agent" title={originHint({ origin: "agent" })}>Agent</span>
      <span className="am-ins am-ins-incoming" title={originHint({ origin: "incoming" })}>Outside AMark</span>
      <span className="am-ins am-ins-mixed" title="Written by more than one">You + agent</span>
      <del className="am-del" title="Text that was removed">Removed</del>
    </div>
  );
}

function ChangeRow({ doc, review, c, index, numbers }: { doc: Doc; review: DocReview; c: Change; index: number; numbers: Map<string, number> }) {
  const audit = review.audit;
  const parts = changeParts(c, (t) => readableCitations(t, numbers));
  const label = originLabel(c);
  const tone = originClass(c);
  const words = [parts.del && `removed “${parts.del}”`, parts.ins && `added “${parts.ins}”`].filter(Boolean).join(", ") || "line breaks or spacing";
  const agentRow = c.origin === "agent" || c.origin === "mixed";
  // Outside text that is not approved is decided in the banner above the document (N2-09).
  const inBanner = useProposals((s) => s.status[doc.path ?? ""]?.state === "unapproved") && hasOutsideText(c);
  return (
    <li
      data-testid="review-row"
      data-origin={c.origin}
      onClick={() => {
        focusChange(doc.id, c.id);
        revealChange(doc.id, c);
      }}
      className={`cursor-pointer border-b border-line px-3 py-2 hover:bg-hover ${review.focusedId === c.id ? "bg-selected" : ""}`}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px]">
        <span className={`rv-badge rv-badge-${tone}`} title={originHint(c)} data-testid="change-origin">
          {label}
        </span>
        {inBanner ? (
          <span className="ml-auto text-[11px] text-muted" data-testid="row-in-banner" title={DECIDE_IN_BANNER}>
            Approve or revert in the banner above
          </span>
        ) : (
          <span className="ml-auto flex gap-1">
            <button
              className="rounded px-1.5 text-[11.5px] text-accent hover:bg-hover"
              data-testid="row-accept"
              aria-label={`Accept change ${index + 1}`}
              title={`Accept${keyHint("change_accept")}`}
              onClick={(e) => {
                e.stopPropagation();
                accept(doc.id, c.id);
              }}
            >
              Accept
            </button>
            <button
              className="rounded px-1.5 text-[11.5px] text-muted hover:bg-hover"
              data-testid="row-reject"
              aria-label={`Reject change ${index + 1}`}
              title={`${audit ? "Reject: reverts the text and commits it when the file matches the last commit" : "Reject"}${keyHint("change_reject")}`}
              onClick={(e) => {
                e.stopPropagation();
                void reject(doc.id, c.id);
              }}
            >
              Reject
            </button>
          </span>
        )}
      </div>
      {audit && c.attribution && <Attribution a={c.attribution} commits={audit.commits} />}
      {agentRow && <AgentReason path={doc.path!} oldText={c.oldText} newText={c.newText} {...(c.agentEdits ? { editIds: c.agentEdits } : {})} />}
      {/* The keyboard's way into the row (its click is the row's). */}
      <button
        type="button"
        data-testid="review-show"
        aria-label={`Show change ${index + 1} in the document. ${label}: ${words}`}
        aria-current={review.focusedId === c.id || undefined}
        title={`Show in the document\n${parts.kind} · ${c.id}`}
        className="mt-1 block w-full rounded text-left text-[12.5px] leading-snug break-words"
      >
        {parts.del && <del className="am-del">{parts.del}</del>}
        {parts.del && parts.ins && " "}
        {parts.ins && <ins className={`am-ins am-ins-${tone} no-underline`}>{parts.ins}</ins>}
        {parts.kind === "Spacing" && <span className="text-muted">Line breaks or spacing changed</span>}
      </button>
    </li>
  );
}

function baselineWords(origin: DocReview["origin"]): string {
  switch (origin.kind) {
    case "audit":
      return `the last reviewed commit ${origin.label ?? ""}`.trim();
    case "version":
      return `version “${origin.label ?? origin.ref}”`;
    case "git": {
      const label = origin.label ?? origin.ref ?? "";
      return /^(last commit|the commit before)/.test(label) ? `the ${label.replace(/^the /, "")}` : `git ${label}`;
    }
    case "current":
      return "a moment you chose";
    default:
      return "the file as first opened";
  }
}

function ReviewTab() {
  const doc = useDocuments((s) => s.docs.find((d) => d.id === s.activeId));
  const review = useReview((s) => (doc ? s.byDoc[doc.id] : undefined));
  const reason = useRejectReason((s) => (doc ? (s.byDoc[doc.id] ?? "") : ""));
  const [asking, setAsking] = useState<{ docId: string; what: "accept" | "reject" } | null>(null);
  const unapproved = useProposals((s) => (doc?.path ? s.status[doc.path]?.state === "unapproved" : false));
  const numbers = useMemo(() => labelNumbers(doc?.text ?? "", review?.baseline ?? ""), [doc?.text, review?.baseline]);
  if (!doc || !review) return <Empty>{doc ? "Review is available for saved files." : "Open a document to review its changes."}</Empty>;
  const audit = review.audit;
  const problem = review.auditProblem;
  const n = review.changes.length;
  const yours = review.changes.filter((c) => c.origin === "in-app" || c.authors?.includes("in-app")).length;
  const question = asking?.docId === doc.id && n > 0 ? asking.what : null;
  // Accept all / Reject all would decide outside text that is not approved: that goes through the banner (N2-09).
  const inBanner = unapproved && review.changes.some(hasOutsideText);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="border-b border-line px-3 py-2 text-[12px]">
        <div className="text-muted">
          {audit && <span className="mr-1.5 rounded bg-selected px-1 text-[10.5px] text-accent" data-testid="audit-chip">audit</span>}
          Comparing with {baselineWords(review.origin)}
        </div>
        {problem && (
          <div className="mt-1.5 rounded border border-line bg-bg px-2 py-1.5 text-[11.5px] text-muted" data-testid="audit-problem">
            {problem.kind === "untrusted" ? (
              <>
                <div>This file is in audit mode, which reads git history. Trust its repository first: git can run programs configured there.</div>
                <button
                  className="mt-1 rounded bg-primary px-2 py-0.5 text-primary-fg"
                  onClick={() => void trustRepo(dirname(doc.path!)).then(() => refreshAudit(doc.id, "pointer"), fail)}
                >
                  Trust
                </button>
              </>
            ) : (
              <div>Audit could not read git: {problem.message}</div>
            )}
          </div>
        )}
        {n > 0 && inBanner && (
          <div className="mt-1.5 text-[11.5px] text-muted" data-testid="bulk-in-banner">
            Some changes came from outside AMark and are not approved. Approve or revert them in the banner above the document; then Accept all and Reject all come back.
          </div>
        )}
        {n > 0 && !question && !inBanner && (
          <div className="mt-1.5 flex flex-wrap gap-1">
            <button
              className="rounded bg-primary px-2 py-0.5 text-[12px] text-primary-fg"
              data-testid="accept-all"
              onClick={() => (audit ? setAsking({ docId: doc.id, what: "accept" }) : acceptEverything(doc.id))}
            >
              Accept all
            </button>
            <button className="rounded border border-control px-2 py-0.5 text-[12px] hover:bg-hover" data-testid="reject-all" onClick={() => setAsking({ docId: doc.id, what: "reject" })}>
              Reject all…
            </button>
          </div>
        )}
        {question === "reject" && (
          <InlineConfirm
            testId="reject-all-confirm"
            question={
              <>
                Revert {n === 1 ? "this change" : `all ${n} changes`}
                {yours > 0 ? `, ${yours === n ? (n === 1 ? "which has your own typing" : "all with your own typing") : `${yours} of them with your own typing`}` : ""}?
                {audit ? " The revert is committed when the file matches the last commit." : ""}
              </>
            }
            confirm={`Revert ${changeWord(n)}`}
            onCancel={() => setAsking(null)}
            onConfirm={() => {
              setAsking(null);
              void reject(doc.id, "all");
            }}
          />
        )}
        {question === "accept" && (
          <InlineConfirm
            testId="accept-all-confirm"
            tone="primary"
            question={`Accept ${n === 1 ? "this change" : `all ${n} changes`} and mark everything committed as reviewed? AMark cannot move that mark back.`}
            confirm={`Accept ${changeWord(n)}`}
            onCancel={() => setAsking(null)}
            onConfirm={() => {
              setAsking(null);
              acceptEverything(doc.id);
            }}
          />
        )}
        {n > 0 && <Legend />}
        {audit && (
          <>
            {n > 0 && (
              <input
                value={reason}
                onChange={(e) => setRejectReason(doc.id, e.target.value)}
                placeholder="Reason for rejecting (optional)"
                aria-label="Reason for rejecting"
                data-testid="audit-reason"
                title="Goes into the commit message: Rejected in AMark: <reason>"
                className="mt-1.5 w-full rounded border border-control bg-bg px-2 py-0.5 text-[12px] outline-none focus:border-accent"
              />
            )}
            <AuditHeader docId={doc.id} />
          </>
        )}
        {!audit && <BaselinePicker docId={doc.id} path={doc.path!} />}
      </div>
      {!problem && <GitOffLine path={doc.path!} />}
      <div className="min-h-0 flex-1 overflow-auto">
        <ProposalsSection doc={doc} />
        {n === 0 && <Empty>No changes to review</Empty>}
        <ul aria-label="Changes">
          {review.changes.map((c, i) => (
            <ChangeRow key={c.id} doc={doc} review={review} c={c} index={i} numbers={numbers} />
          ))}
        </ul>
      </div>
    </div>
  );
}

const TAB_ICONS: Record<DrawerTab, IconName> = { versions: "history", review: "review", sources: "link" };

export function Drawer() {
  const tab = useLayout((s) => s.drawerTab);
  const setTab = useLayout((s) => s.setDrawerTab);
  const activeId = useDocuments((s) => s.activeId);
  const changeCount = useReview((s) => (activeId ? (s.byDoc[activeId]?.changes.length ?? 0) : 0));
  const activePath = useDocuments((s) => s.docs.find((d) => d.id === activeId)?.path ?? null);
  const proposalCount = useProposals((s) => (activePath ? s.open.filter((p) => p.path === activePath).length : 0));
  const count = changeCount + proposalCount;
  const folder = useFolder((s) => s.folder);
  // The drawer's toggle counts the folder's proposals, this tab this file's: it says what is elsewhere.
  const elsewhere = useProposals((s) => Object.entries(folderCounts(s.open, folder)).reduce((n, [path, c]) => (path === activePath ? n : n + c), 0));
  // Citations of the active document that are missing, changed or gone.
  const cited = useCitations((s) => (activeId ? s.byDoc[activeId] : undefined));
  const attention = useSources((s) => cited?.filter((c) => needsAttention(statusOf(s, c).status)).length ?? 0);
  const strip = useTabStrip({ keys: TABS.map((t) => t.id), active: tab, activate: (id) => setTab(id as DrawerTab) });
  const [bar, width] = useElementWidth<HTMLDivElement>();
  // Narrow drawer: icons instead of words, so that the counts are never cut off.
  const icons = below(width, 272);
  return (
    <aside className="flex h-full flex-col bg-panel" aria-label="Versions, review and sources">
      <div ref={bar} data-tauri-drag-region className="bar min-w-0 px-2">
        <div {...strip.listProps} aria-label="Drawer sections" className="no-drag relative flex min-w-0 items-center gap-1 overflow-x-auto">
          {TABS.map((t) => {
            const badge = t.id === "review" ? count : t.id === "sources" ? attention : 0;
            const others = t.id === "review" && elsewhere > 0 ? `${elsewhere} more proposal${elsewhere === 1 ? "" : "s"} in other files` : "";
            const own = badge === 0 ? "" : t.id === "review" ? `${badge} to review${others ? " in this file" : ""}` : `${badge} ${badge === 1 ? "citation needs" : "citations need"} attention`;
            const note = [own, others].filter(Boolean).join("; ");
            return (
              <div key={t.id} role="presentation" data-strip-key={t.id} className="flex shrink-0">
                <button
                  {...strip.tabProps(t.id)}
                  type="button"
                  id={`drawer-tab-${t.id}`}
                  aria-controls="drawer-tabpanel"
                  aria-label={note ? `${t.label}, ${note}` : t.label}
                  title={note ? `${t.label}: ${note}` : t.label}
                  onClick={() => setTab(t.id)}
                  className={`flex h-7 items-center gap-1 rounded px-2 text-[13px] ${tab === t.id ? "bg-selected font-medium text-fg" : "text-muted hover:bg-hover hover:text-fg"}`}
                >
                  {icons ? (
                    <span className="flex" data-testid={`drawer-icon-${t.id}`}>
                      <Icon name={TAB_ICONS[t.id]} size={15} />
                    </span>
                  ) : (
                    <span>{t.label}</span>
                  )}
                  {badge > 0 && (
                    <span data-badge={t.id} className={`shrink-0 rounded-full px-1.5 text-[10.5px] ${t.id === "review" ? "bg-primary text-primary-fg" : "bg-danger-solid text-danger-fg"}`}>
                      {badge}
                    </span>
                  )}
                </button>
              </div>
            );
          })}
        </div>
      </div>
      <div id="drawer-tabpanel" role="tabpanel" aria-labelledby={`drawer-tab-${tab}`} className="flex min-h-0 flex-1 flex-col">
        {tab === "versions" ? <VersionsTab /> : tab === "review" ? <ReviewTab /> : <SourcesTab />}
      </div>
    </aside>
  );
}
