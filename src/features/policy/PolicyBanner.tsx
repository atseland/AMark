import { errorMessage } from "../../lib/ipc";
import { basename } from "../../lib/paths";
import { useDocuments, type Doc } from "../../stores/documents";
import { useUi } from "../../stores/ui";
import type { ModeInfo } from "./ipc";
import { MODES, usePolicy } from "./store";

const modeName = (info: ModeInfo) => MODES.find((m) => m.id === info.mode)?.label ?? info.mode;

/** What the broken file means for the open document, in one or two sentences. */
export function policyEffect(info: ModeInfo, name: string): string {
  const mode = modeName(info);
  if (info.policy_kept) {
    const which = info.policy_kept === "approved" ? "the approved version of the policy" : "the last version of the policy that could be read";
    return `${name} is in ${mode} mode: AMark keeps applying ${which}, together with its protection of the instruction files, until the file is fixed.`;
  }
  return `${name} is in ${mode} mode now. AMark has no earlier version of this policy, so only the instruction files and the policy file itself are protected; any other protection this file had does not apply until the policy is fixed.`;
}

/** The policy file is TOML: it is opened as its text. */
async function openPolicy(file: string): Promise<void> {
  await useDocuments.getState().openFile(file);
  const d = useDocuments.getState().docs.find((x) => x.path === file);
  if (d && d.view !== "source") useDocuments.getState().setView(d.id, "source");
}

/** Shown above every document of a project whose `.amark/policy.toml` cannot be used, for as long as that is so. */
export function PolicyBanner({ doc }: { doc: Doc }) {
  const info = usePolicy((s) => (doc.path ? s.byPath[doc.path] : undefined));
  const error = info?.policy_error;
  if (!error || !info?.policy_file) return null;
  const file = info.policy_file;
  const itself = doc.path === file;
  return (
    <div role="alert" className="mx-3 mt-2 flex flex-wrap items-start gap-x-3 gap-y-1 rounded-lg border border-danger bg-danger/10 px-3 py-2 text-[12.5px]" data-testid="policy-banner">
      <div className="min-w-0 flex-1 basis-64">
        <div className="font-medium text-danger">The agent policy file is broken</div>
        <div className="text-fg" data-testid="policy-effect">
          {policyEffect(info, itself ? "This file" : basename(doc.path!))}
        </div>
        <div className="break-words text-muted">
          {error.charAt(0).toUpperCase() + error.slice(1)}.
        </div>
      </div>
      {!itself && (
        <button
          className="shrink-0 rounded border border-control bg-bg px-2 py-0.5 hover:bg-hover"
          data-testid="policy-open"
          onClick={() => void openPolicy(file).catch((e) => useUi.getState().notify(errorMessage(e), "error"))}
        >
          Open policy file
        </button>
      )}
    </div>
  );
}
