/** Settings > About: which build this is, and what to send or read when something is wrong. */
import { useEffect, useState } from "react";
import { runCommand } from "../../app/commands";
import { ipc } from "../../lib/ipc";
import { Markdown } from "../chat/Markdown";
import { readmeForApp } from "./readme";

const BUTTON = "rounded-md border border-control px-3 py-1.5 text-[12.5px] text-fg hover:bg-hover";

export function About() {
  const [info, setInfo] = useState<{ version: string; build?: string } | null>(null);
  const [readme, setReadme] = useState<string | null>(null);
  useEffect(() => {
    let gone = false;
    ipc.appInfo().then(
      (i) => !gone && setInfo(i),
      () => undefined,
    );
    return () => {
      gone = true;
    };
  }, []);
  const toggleReadme = async () => {
    if (readme !== null) return setReadme(null);
    // The README of this build, shown here: the app has no web page of its own to link to.
    setReadme(readmeForApp((await import("../../../README.md?raw")).default));
  };
  return (
    <div className="text-[13px] text-muted">
      <p>AMark: a Markdown editor with a browser and an agent next to your documents.</p>
      <p className="mt-2 text-fg select-text" data-testid="app-version">
        Version {info?.version ?? "…"}
        {info?.build === "debug" ? " (debug build)" : ""}
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <button type="button" className={BUTTON} onClick={() => runCommand("copy_diagnostics")}>
          Copy diagnostics
        </button>
        <button type="button" className={BUTTON} aria-expanded={readme !== null} onClick={() => void toggleReadme()}>
          {readme === null ? "Read the README" : "Hide the README"}
        </button>
      </div>
      <p className="mt-1.5 text-[11.5px] text-faint">Diagnostics hold versions, counts and the recent log, never document text.</p>
      {readme !== null && (
        <div className="mt-4 border-t border-line pt-3 text-[12.5px] text-fg" data-testid="readme">
          <Markdown text={readme} />
        </div>
      )}
    </div>
  );
}
