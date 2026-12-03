import { useRef, type KeyboardEvent } from "react";
import { CloseButton, Dialog } from "../../components/Dialog";
import { rovingTarget } from "../../components/strip";
import type { ThemePref, ViewMode } from "../../lib/ipc";
import { useFolder } from "../../stores/folder";
import { clampZoom, useSettings, ZOOM_STEP } from "../../stores/settings";
import { useUi, type SettingsSection } from "../../stores/ui";
import { ToolsSettings } from "../git/ToolsSettings";
import { ShortcutList } from "../shortcuts/ShortcutList";
import { About } from "./About";
import { Field, Group, Segmented, Switch, TextSetting } from "./controls";
import { ReadingSettings } from "./ReadingSettings";
import { ReviewSettings } from "./ReviewSettings";
import { ScrollArea } from "./ScrollArea";

const SECTIONS: Array<{ id: SettingsSection; label: string }> = [
  { id: "general", label: "General" },
  { id: "editor", label: "Editor" },
  { id: "review", label: "Review" },
  { id: "agent", label: "Agent" },
  { id: "tools", label: "Tools" },
  { id: "shortcuts", label: "Shortcuts" },
  { id: "about", label: "About" },
];

function General() {
  const prefs = useSettings((s) => s.prefs);
  const update = useSettings((s) => s.update);
  const zoomBy = (z: number) => void update({ zoom: clampZoom(z) });
  const small = "h-6 w-6 rounded-md border border-control hover:bg-hover";
  return (
    <>
      <Field label="Theme" hint="System follows macOS appearance.">
        <Segmented<ThemePref>
          value={prefs.theme}
          onChange={(theme) => void update({ theme })}
          options={[
            { value: "system", label: "System" },
            { value: "light", label: "Light" },
            { value: "dark", label: "Dark" },
          ]}
        />
      </Field>
      <Field label="Zoom" hint="Scales the whole window. Also ⌘= / ⌘- / ⌘0.">
        <div className="flex items-center gap-2 text-[12px]" role="group" aria-label="Zoom">
          <button type="button" className={small} onClick={() => zoomBy(prefs.zoom - ZOOM_STEP)} aria-label="Zoom out">
            −
          </button>
          <span className="w-12 text-center tabular-nums" role="status">
            {Math.round(prefs.zoom * 100)}%
          </span>
          <button type="button" className={small} onClick={() => zoomBy(prefs.zoom + ZOOM_STEP)} aria-label="Zoom in">
            +
          </button>
          <button type="button" className="rounded-md px-2 py-1 text-accent hover:bg-hover" onClick={() => zoomBy(1)}>
            Reset
          </button>
        </div>
      </Field>
      <Group title="File tree">
        <Field label="Show ignored files" hint="Include files matched by .gitignore.">
          <Switch
            checked={prefs.folder_show_ignored ?? false}
            onChange={(v) => void update({ folder_show_ignored: v }).then(() => useFolder.getState().refreshTree())}
          />
        </Field>
      </Group>
    </>
  );
}

function Editor() {
  const prefs = useSettings((s) => s.prefs);
  const update = useSettings((s) => s.update);
  return (
    <>
      <Field label="Default view" hint="View used when a document is opened.">
        <Segmented<ViewMode>
          value={prefs.default_view}
          onChange={(default_view) => void update({ default_view })}
          options={[
            { value: "formatted", label: "Formatted" },
            { value: "source", label: "Source" },
          ]}
        />
      </Field>
      <Group title="Reading">
        <ReadingSettings />
      </Group>
      <Group title="Text">
        <Field label="Line numbers in Source view">
          <Switch checked={prefs.show_line_numbers_raw} onChange={(v) => void update({ show_line_numbers_raw: v })} />
        </Field>
        <Field label="Inline maths" hint="Read $…$ as maths (display $$…$$ always works). Applies the next time a document is loaded.">
          <Switch checked={prefs.inline_math !== false} onChange={(v) => void update({ inline_math: v })} />
        </Field>
      </Group>
      <Group title="Images and pasting">
        <Field label="Image folder" hint="Where pasted images go, relative to the document. <docname> and <date> are replaced.">
          <TextSetting
            label="Image folder"
            value={prefs.image_folder_template ?? ""}
            placeholder="<docname>.assets/"
            onSave={(v) => void update({ image_folder_template: v === "" ? undefined : v })}
          />
        </Field>
        <Field label="Images chosen by path" hint="Copy: the file is copied next to the document. Link: a file already inside the document's folder is linked where it is.">
          <Segmented<"copy" | "link">
            value={prefs.image_insert_mode ?? "copy"}
            onChange={(image_insert_mode) => void update({ image_insert_mode })}
            options={[
              { value: "copy", label: "Copy" },
              { value: "link", label: "Link" },
            ]}
          />
        </Field>
        <Field label="Pasted front matter" hint="Text that starts with a --- block: ask, keep it, or leave it out.">
          <Segmented<"ask" | "keep" | "strip">
            value={prefs.paste_front_matter_mode ?? "ask"}
            onChange={(paste_front_matter_mode) => void update({ paste_front_matter_mode })}
            options={[
              { value: "ask", label: "Ask" },
              { value: "keep", label: "Keep" },
              { value: "strip", label: "Strip" },
            ]}
          />
        </Field>
      </Group>
    </>
  );
}

function Agent() {
  const autonomy = useSettings((s) => s.prefs.agent_browser_autonomy) ?? "ask_new_sites";
  const update = useSettings((s) => s.update);
  return (
    <Field
      label="Browser autonomy"
      hint={
        autonomy === "trusted"
          ? "The agent may open any site and read every tab without asking, including pages you are signed in to. A page it reads could talk it into sending your data out in a URL."
          : "The agent asks before opening a site you have not visited in this session (or a URL with a long query), and before reading a page of a site you have not let it use in the chat."
      }
    >
      <Segmented<"ask_new_sites" | "trusted">
        value={autonomy}
        onChange={(agent_browser_autonomy) => void update({ agent_browser_autonomy })}
        options={[
          { value: "ask_new_sites", label: "Ask for new sites" },
          { value: "trusted", label: "Trusted" },
        ]}
      />
    </Field>
  );
}

function Body({ section }: { section: SettingsSection }) {
  switch (section) {
    case "general":
      return <General />;
    case "editor":
      return <Editor />;
    case "review":
      return <ReviewSettings />;
    case "agent":
      return <Agent />;
    case "tools":
      return <ToolsSettings />;
    case "shortcuts":
      return <ShortcutList filter />;
    case "about":
      return <About />;
  }
}

function Open() {
  const section = useUi((s) => s.settingsSection);
  const close = useUi((s) => s.closeSettings);
  const openSettings = useUi((s) => s.openSettings);
  const nav = useRef<HTMLElement>(null);
  const onKey = (e: KeyboardEvent, at: number) => {
    const key = e.key === "ArrowDown" ? "ArrowRight" : e.key === "ArrowUp" ? "ArrowLeft" : e.key;
    const to = rovingTarget(key, at, SECTIONS.length);
    if (to === null) return;
    e.preventDefault();
    nav.current?.querySelectorAll<HTMLElement>("button")[to]?.focus();
    openSettings(SECTIONS[to]!.id);
  };
  const label = SECTIONS.find((s) => s.id === section)?.label ?? "";
  return (
    <Dialog
      label="Settings"
      onClose={close}
      className="flex h-[600px] max-h-[calc(100vh-24px)] w-[700px] max-w-[94vw] overflow-hidden rounded-lg border border-line bg-bg shadow-2xl"
    >
      <nav ref={nav} className="w-40 shrink-0 overflow-y-auto border-r border-line bg-sidebar p-2 pt-4 max-[700px]:w-28" aria-label="Settings sections">
        <div className="px-2 pb-2 text-[12px] uppercase tracking-wide text-faint">Settings</div>
        {SECTIONS.map((s, i) => (
          <button
            key={s.id}
            type="button"
            aria-current={section === s.id ? "page" : undefined}
            tabIndex={section === s.id ? 0 : -1}
            data-autofocus={section === s.id || undefined}
            onClick={() => openSettings(s.id)}
            onKeyDown={(e) => onKey(e, i)}
            className={`mb-0.5 block h-7 w-full rounded px-2.5 text-left text-[13px] ${section === s.id ? "bg-selected font-medium shadow-[inset_3px_0_0_var(--accent)]" : "hover:bg-hover"}`}
          >
            {s.label}
          </button>
        ))}
      </nav>
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex items-center justify-between gap-3 pt-3 pr-3 pb-1 pl-6 max-[700px]:pl-4">
          <h2 className="text-[16px] font-semibold">{label}</h2>
          <CloseButton onClick={close} />
        </div>
        <ScrollArea resetKey={section} className="px-6 pb-6 max-[700px]:px-4">
          <Body section={section} />
        </ScrollArea>
      </div>
    </Dialog>
  );
}

export function SettingsDialog() {
  return useUi((s) => s.settingsOpen) ? <Open /> : null;
}
