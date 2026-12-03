/**
 * Related items across files (M9): what the same agent turn changed or proposed elsewhere. Edits
 * and proposals of AMark's own chats carry the name of the turn that made them.
 */
import { useEffect, useMemo } from "react";
import { create } from "zustand";
import { reviewIpc } from "../../lib/ipc";
import { useProposals } from "../proposals/store";
import type { Proposal } from "../proposals/ipc";
import type { ReviewItem } from "./items";
import { loadReasons, useReasons } from "./reasons";
import { useWaitingFiles, type ReviewFile } from "./toReview";

export interface Related {
  path: string;
  rel: string;
  tag: string;
}

/** The turns an item of the file at `path` came from. */
export function turnsOf(item: ReviewItem, path: string, turns: Record<string, Record<string, string>>): string[] {
  if (item.kind === "proposal") return item.proposal.turn ? [item.proposal.turn] : [];
  if (item.kind !== "change") return [];
  const mine = turns[path] ?? {};
  return [...new Set((item.change.agentEdits ?? []).map((id) => mine[id]).filter((t): t is string => !!t))];
}

/** The items of other files that came from one of `turns`, by file and then tag. */
export function relatedItems(turns: readonly string[], self: string, files: readonly ReviewFile[], edits: ReadonlyArray<{ path: string; id: string }>, proposals: readonly Proposal[]): Related[] {
  if (!turns.length) return [];
  const byEdit = new Map<string, Set<string>>();
  for (const e of edits) {
    if (!byEdit.has(e.path)) byEdit.set(e.path, new Set());
    byEdit.get(e.path)!.add(e.id);
  }
  const proposed = new Set(proposals.filter((p) => p.turn && turns.includes(p.turn)).map((p) => p.id));
  const out: Related[] = [];
  for (const file of files) {
    if (file.path === self) continue;
    for (const item of file.items) {
      const hit = item.kind === "proposal" ? proposed.has(item.proposal.id) : item.kind === "change" && !!item.change.agentEdits?.some((id) => byEdit.get(file.path)?.has(id));
      if (hit) out.push({ path: file.path, rel: file.rel, tag: item.tag });
    }
  }
  return out;
}

const useTurnEdits = create<{ byTurn: Record<string, Array<{ path: string; id: string }>> }>(() => ({ byTurn: {} }));

/** Reads which files a turn edited (again: a turn that is running writes more). */
async function loadTurn(turn: string): Promise<void> {
  try {
    const edits = (await reviewIpc.turnEdits(turn)) ?? [];
    useTurnEdits.setState((s) => ({ byTurn: { ...s.byTurn, [turn]: edits } }));
  } catch (e) {
    console.error("could not look up related changes", e);
  }
}

export function useRelated(item: ReviewItem, path: string): Related[] {
  const reasons = useReasons((s) => s.turns);
  const files = useWaitingFiles();
  const proposals = useProposals((s) => s.open);
  const byTurn = useTurnEdits((s) => s.byTurn);
  useEffect(() => {
    if (item.kind === "change" && item.change.agentEdits?.length) void loadReasons(path);
  }, [item, path]);
  const turns = useMemo(() => turnsOf(item, path, reasons), [item, path, reasons]);
  const key = turns.join("\n");
  // The files with something waiting say when it is worth looking again.
  const others = files.map((f) => `${f.path}:${f.undecided}`).join("|");
  useEffect(() => {
    for (const t of key ? key.split("\n") : []) void loadTurn(t);
  }, [key, others]);
  // A turn's edits are told apart by their ids: the other files' ids must have been read.
  return useMemo(() => relatedItems(turns, path, files, turns.flatMap((t) => byTurn[t] ?? []), proposals), [turns, path, files, byTurn, proposals]);
}
