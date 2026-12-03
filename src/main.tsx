import { createRoot } from "react-dom/client";
import "./index.css";
import { App } from "./app/App";
import { installConsoleBridge } from "./lib/consoleBridge";

installConsoleBridge();

// Debugging/verification handle (used by scripted smoke runs, see docs/DEVLOG.md).
import { useDocuments } from "./stores/documents";
import { useFolder } from "./stores/folder";
import { useLayout } from "./stores/layout";
import { useSettings } from "./stores/settings";
import { getEditor } from "./features/editor/formatCommands";
import { runCommand } from "./app/commands";
import { exportDoc } from "./features/export/run";
import { handlers } from "./bridge/handlers";
import { useImages } from "./features/images/store";
import { confirmFlushed } from "./app/quit";
(window as unknown as { __amark: unknown }).__amark = { useDocuments, useFolder, useLayout, useSettings, getEditor, runCommand, exportDoc, handlers, useImages, confirmFlushed };

createRoot(document.getElementById("root")!).render(<App />);
