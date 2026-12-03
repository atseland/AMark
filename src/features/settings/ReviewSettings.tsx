import { useSettings } from "../../stores/settings";
import { DEFAULT_AGENT_NAME, useComments } from "../comments/store";
import { Field, Segmented, TextSetting } from "./controls";

type Granularity = "word" | "sentence" | "block";

/** A name in the preferences. Empty means the default. */
function NameInput({ pref, label, placeholder }: { pref: "reviewer_name" | "agent_comment_name"; label: string; placeholder: string }) {
  const stored = useSettings((s) => s.prefs[pref]) ?? "";
  return <TextSetting label={label} value={stored} placeholder={placeholder} maxLength={80} onSave={(v) => void useSettings.getState().update({ [pref]: v })} />;
}

export function ReviewSettings() {
  const granularity = useSettings((s) => s.prefs.diff_granularity) ?? "sentence";
  const update = useSettings((s) => s.update);
  const osName = useComments((s) => s.osName);
  return (
    <>
      <Field label="Group changes by" hint="How much one change in the review covers.">
        <Segmented<Granularity>
          value={granularity}
          onChange={(diff_granularity) => void update({ diff_granularity })}
          options={[
            { value: "word", label: "Word" },
            { value: "sentence", label: "Sentence" },
            { value: "block", label: "Block" },
          ]}
        />
      </Field>
      <Field label="Your name" hint="Author of the comments and replies you write. Empty: the name of your macOS account.">
        <NameInput pref="reviewer_name" label="Your name" placeholder={osName || "Reviewer"} />
      </Field>
      <Field label="Agent's name" hint="Author of the comments and replies an agent writes.">
        <NameInput pref="agent_comment_name" label="Agent's name" placeholder={DEFAULT_AGENT_NAME} />
      </Field>
    </>
  );
}
