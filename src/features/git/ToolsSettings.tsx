import { useCallback, useEffect, useState } from "react";
import { errorMessage } from "../../lib/ipc";
import { AGENT_NAMES } from "../chat/agents";
import { useSettings } from "../../stores/settings";
import { useUi } from "../../stores/ui";
import { TextSetting } from "../settings/controls";
import { cliIpc, toolsIpc, type CliInstall, type ToolInfo } from "./ipc";

const LABELS: Record<string, { title: string; used: string }> = {
  claude: { title: "Claude Code", used: "the agent chat" },
  codex: { title: "Codex CLI", used: "the agent chat" },
  gemini: { title: "Gemini CLI", used: "the agent chat (experimental)" },
  pandoc: { title: "pandoc", used: "export to Word, PDF and HTML" },
  typst: { title: "typst", used: "PDF export" },
  git: { title: "git", used: "changed files, history, git baselines" },
};

const SOURCE_TEXT: Record<string, string> = {
  override: "set here",
  env: "environment variable",
  path: "PATH",
  login: "your login shell's PATH",
  known: "a usual install folder",
};

/** A path on one line, cut in the middle: the end (folder and program) stays; all of it in the tooltip. */
function MiddlePath({ path }: { path: string }) {
  const at = path.lastIndexOf("/");
  return (
    <span className="flex min-w-0 font-mono select-text" title={path} data-testid="tool-path">
      <span className="truncate">{path.slice(0, Math.max(0, at))}</span>
      <span className="max-w-full shrink-0 truncate">{path.slice(Math.max(0, at))}</span>
    </span>
  );
}

function ToolRow({ tool, onSaved }: { tool: ToolInfo; onSaved: () => void }) {
  const update = useSettings((s) => s.update);
  const stored = useSettings((s) => s.prefs.tool_paths);
  const save = async (v: string) => {
    const next = { ...(stored ?? {}) };
    if (v.trim()) next[tool.name] = v.trim();
    else delete next[tool.name];
    await update({ tool_paths: Object.keys(next).length ? next : undefined });
    onSaved();
  };
  const meta = LABELS[tool.name] ?? { title: tool.name, used: "" };
  return (
    <div className="border-b border-line py-3 last:border-0" data-testid={`tool-${tool.name}`}>
      <div className="flex items-baseline gap-2">
        <span className="text-[13px] font-medium">{meta.title}</span>
        <span className="text-[11.5px] text-faint">{meta.used}</span>
      </div>
      {tool.path ? (
        <div className="mt-0.5 text-[12px]">
          <MiddlePath path={tool.path} />
          <div className="text-faint">
            {tool.version ?? "version unknown"} · found via {tool.source ? (SOURCE_TEXT[tool.source] ?? tool.source) : "?"}
          </div>
        </div>
      ) : (
        <div className="mt-0.5 text-[12px] text-danger">Not found. Install it, or enter its path below.</div>
      )}
      {tool.override_problem && <div className="mt-0.5 text-[11.5px] text-danger">The path set here is not used: {tool.override_problem}</div>}
      <div className="mt-1.5 flex gap-1">
        <TextSetting
          label={`Path to ${meta.title}`}
          value={tool.override ?? ""}
          placeholder="Override path (leave empty to detect)"
          onSave={(v) => void save(v)}
          className="min-w-0 flex-1 font-mono text-[12px]"
        />
        {tool.override && (
          <button type="button" className="rounded px-2 py-0.5 text-[12px] text-muted hover:bg-hover" onClick={() => void save("")}>
            Reset
          </button>
        )}
      </div>
    </div>
  );
}

function Snippet({ title, text }: { title: string; text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="mt-2">
      <div className="flex items-center text-[12px] text-muted">
        <span className="flex-1">{title}</span>
        <button
          className="rounded px-2 py-0.5 hover:bg-hover"
          onClick={() => {
            void navigator.clipboard.writeText(text).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            });
          }}
        >
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <pre className="mt-0.5 overflow-x-auto rounded bg-hover px-2 py-1.5 font-mono text-[11.5px] select-text">{text}</pre>
    </div>
  );
}

export function ToolsSettings() {
  const [tools, setTools] = useState<ToolInfo[] | null>(null);
  const [cli, setCli] = useState<CliInstall | null>(null);
  const [busy, setBusy] = useState(false);
  const reload = useCallback(() => {
    toolsIpc.status().then(setTools, () => setTools([]));
  }, []);
  useEffect(() => {
    reload();
    cliIpc.installStatus().then(setCli, () => undefined);
  }, [reload]);

  const install = async () => {
    setBusy(true);
    try {
      setCli(await cliIpc.install());
    } catch (e) {
      useUi.getState().notify(errorMessage(e), "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div>
      <p className="mb-1 text-[12px] text-faint">
        AMark looks for these programs in your login shell&apos;s PATH and the usual install folders, because an app started from the Dock does not get your terminal&apos;s PATH.
      </p>
      {tools === null && <p className="text-[12px] text-faint">Checking…</p>}
      {/* One section per agent of the chat: its program (and, later, what only it needs). */}
      {AGENT_NAMES.map((agent) => {
        const program = tools?.find((t) => t.name === agent.tool);
        if (!program) return null;
        return (
          <section key={agent.id} aria-label={`${agent.name} (chat agent)`} data-testid={`agent-section-${agent.id}`}>
            <h3 className="mt-3 text-[13px] font-semibold">{agent.name}</h3>
            <ToolRow tool={program} onSaved={reload} />
          </section>
        );
      })}
      {tools && <h3 className="mt-3 text-[13px] font-semibold">Other programs</h3>}
      {tools?.filter((t) => !AGENT_NAMES.some((a) => a.tool === t.name)).map((t) => <ToolRow key={t.name} tool={t} onSaved={reload} />)}
      <button className="mt-1 rounded px-2 py-0.5 text-[12px] text-muted hover:bg-hover" onClick={reload}>
        Detect again
      </button>

      <h3 className="mt-5 text-[13px] font-semibold">Command line</h3>
      <p className="mt-0.5 text-[12px] text-faint">
        The <code>amark</code> command opens documents and prints reviews, versions and diffs for scripts and other agents (<code>amark --help</code>).
      </p>
      <div className="mt-2 flex items-center gap-2">
        <button
          disabled={busy || cli?.bundled === null}
          className="rounded bg-primary px-3 py-1 text-[12px] text-primary-fg disabled:opacity-40"
          onClick={() => void install()}
          data-testid="install-cli"
        >
          {cli?.installed_at ? (cli.up_to_date ? "Reinstall `amark` command" : "Update `amark` command") : "Install `amark` command"}
        </button>
        {cli?.bundled === null && <span className="text-[12px] text-danger">This build does not contain the command.</span>}
      </div>
      {cli?.installed_at && (
        <p className="mt-1 text-[12px] text-muted" data-testid="cli-installed">
          Installed at <span className="font-mono select-text">{cli.installed_at}</span>
          {cli.up_to_date ? "" : " (points to another copy of AMark)"}.
        </p>
      )}
      {cli?.message && <p className="mt-1 text-[12px] text-muted select-text">{cli.message}</p>}

      <h3 className="mt-5 text-[13px] font-semibold">Connect other agents</h3>
      <p className="mt-0.5 text-[12px] text-faint">Lets Claude Code, Claude Desktop, Codex and other MCP clients read reviews and versions of your documents. Install the command first.</p>
      <Snippet title="Claude Code (all projects)" text="claude mcp add --scope user amark -- amark mcp" />
      <Snippet title="Claude Code (this project only)" text="claude mcp add amark -- amark mcp" />
      <Snippet title="Codex" text="codex mcp add amark -- amark mcp" />
      <Snippet title="Claude Desktop and other MCP clients (JSON)" text={'{\n  "mcpServers": {\n    "amark": { "command": "amark", "args": ["mcp"] }\n  }\n}'} />
    </div>
  );
}
