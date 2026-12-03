import { Plugin } from "@milkdown/kit/prose/state";
import { $prose } from "@milkdown/kit/utils";

/**
 * Reports transactions that came from the history plugin (undo / redo; they carry the `history$`
 * meta) so {@link FormattedSync} can tell an explicit undo of a document replacement from ordinary
 * typing that happens to reproduce an earlier body.
 */
export const historyTag = (onStep: () => void) =>
  $prose(
    () =>
      new Plugin({
        appendTransaction(trs) {
          if (trs.some((t) => t.getMeta("history$"))) onStep();
          return null;
        },
      }),
  );
