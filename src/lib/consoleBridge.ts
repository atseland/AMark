import { ipc } from "./ipc";

/** Forwards console errors/warnings and uncaught errors to the Rust side (printed in dev builds). */
export function installConsoleBridge(): void {
  const send = (level: string, args: unknown[]) => {
    const message = args
      .map((a) => (a instanceof Error ? `${a.message}\n${a.stack ?? ""}` : typeof a === "string" ? a : safeStringify(a)))
      .join(" ");
    void ipc.frontendLog(level, message).catch(() => undefined);
  };
  for (const level of ["error", "warn"] as const) {
    const orig = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      orig(...args);
      send(level, args);
    };
  }
  window.addEventListener("error", (e) => {
    if (e.message.startsWith("ResizeObserver loop")) return; // benign, emitted by the panel library
    send("uncaught", [e.message, e.filename, e.lineno]);
  });
  window.addEventListener("unhandledrejection", (e) => send("unhandledrejection", [e.reason]));
}

function safeStringify(v: unknown): string {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}
