// @vitest-environment jsdom
/** M9 phase 4, robustness: deciding while the agent writes, and the margin state around it. */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../lib/ipc", () => ({
  errorMessage: String,
  ipc: { prefsSet: async () => ({}) },
  reviewIpc: { baselineSet: async () => "d", agentReasons: async () => [] },
  agentIpc: {},
  agentEvents: {},
  browserIpc: {},
}));

const { computeChanges } = await import("./changes");
const { applyTextChange, lanesInit } = await import("./lanes");
const { useReview, getReview } = await import("./store");
const { useDocuments } = await import("../../stores/documents");
const { useUi } = await import("../../stores/ui");
const { accept, reject, acceptStack } = await import("./decide");
const { startSession, syncSession } = await import("./session");

const BASE = "# Spec\n\nFirst rule here.\n\nSecond rule here.\n\nThird rule here.\n";
const NOW = "# Spec\n\nFirst rule changed.\n\nSecond rule changed.\n\nThird rule changed.\n";

function setUp(text = NOW) {
  useDocuments.setState({ docs: [{ id: "d", kind: "file", path: "/p/a.md", text, savedText: text, view: "source", status: "ready", saveError: null }], activeId: "d" });
  // The record as the service keeps it: the agent wrote the text.
  const lanes = applyTextChange(lanesInit(BASE.length), BASE, text, "a:e1");
  const { changes } = computeChanges({ baseline: BASE, current: text, lanes });
  useReview.setState({
    byDoc: {
      d: {
        docId: "d",
        path: "/p/a.md",
        baseline: BASE,
        origin: { kind: "file", ref: null, label: null },
        lanes,
        changes,
        focusedId: null,
        conflict: null,
        missing: false,
        audit: null,
        auditProblem: null,
        rev: 1,
        loaded: true,
      },
    },
  });
  syncSession("d");
  return changes;
}
/** The agent writes while the user looks at the cards (the cards still hold the old ids). */
let edits = 1;
const agentWrites = (text: string) => {
  const was = useDocuments.getState().docs[0]!.text;
  const r = getReview("d")!;
  useReview.setState((s) => ({ byDoc: { ...s.byDoc, d: { ...r, lanes: applyTextChange(r.lanes, was, text, `a:e${++edits}`) } } }));
  useDocuments.setState((s) => ({ docs: s.docs.map((d) => ({ ...d, text })) }));
};
const errors = () =>
  useUi
    .getState()
    .notices.filter((n) => n.kind === "error")
    .map((n) => n.message);

startSession();
beforeEach(() => useUi.getState().dismissAll());

describe("deciding while the agent edits the same file", () => {
  it("an edit elsewhere renumbers the changes after it: Accept still takes the change the user saw", () => {
    const shown = setUp();
    const third = shown[2]!;
    // The agent edits the heading above: a new change comes first, every later one moves, and its id with it.
    agentWrites(NOW.replace("# Spec", "# The spec"));
    accept("d", third.id);
    expect(errors()).toEqual([]);
    expect(getReview("d")!.baseline).toContain("Third rule changed.");
    expect(getReview("d")!.baseline).toContain("Second rule here.");
  });

  it("an edit of the same change is refused, in the user's words, and nothing is decided", () => {
    const shown = setUp();
    agentWrites(NOW.replace("Second rule changed.", "Second rule rewritten again."));
    reject("d", shown[1]!.id);
    expect(errors()).toEqual([expect.stringMatching(/changed while you were deciding/)]);
    expect(useDocuments.getState().docs[0]!.text).toContain("Second rule rewritten again.");
    expect(getReview("d")!.baseline).toBe(BASE);
  });

  it("rapid accepts, the agent writing between them, decide each change once", () => {
    setUp();
    // What the cards show at each press: the list as it stands (the margin re-renders after each decision).
    const card = (text: string) => {
      const r = getReview("d")!;
      return r.changes.find((c) => c.baseFrom === r.baseline.indexOf(text) + text.indexOf("here"))!.id;
    };
    accept("d", card("First rule here"));
    const second = card("Second rule here");
    agentWrites(useDocuments.getState().docs[0]!.text.replace("# Spec", "# Intro"));
    accept("d", second);
    accept("d", second); // a double click: the change is decided already
    accept("d", card("Third rule here"));
    const base = getReview("d")!.baseline;
    expect(base).toContain("First rule changed.");
    expect(base).toContain("Second rule changed.");
    expect(base).toContain("Third rule changed.");
    expect(errors()).toHaveLength(1);
    // What is left to decide is the agent's heading only.
    expect(getReview("d")!.changes.map((c) => c.newText.trim())).toEqual(["Intro"]);
  });

  it("Accept block follows its changes too", () => {
    const shown = setUp();
    agentWrites(NOW + "\nA closing line.\n");
    acceptStack("d", [shown[0]!.id, shown[1]!.id], "Spec");
    expect(errors()).toEqual([]);
    expect(getReview("d")!.changes.length).toBe(2);
  });
});

describe("M9 review fixes: which change a decision lands on", () => {
  it("1. the keyboard decides the selected one of two identical edits, not the first", async () => {
    const { runReviewCommand } = await import("./shortcuts");
    const { selectItem } = await import("./session");
    const shown = setUp();
    selectItem("d", shown[1]!.id);
    expect(runReviewCommand("change_accept")).toBe(true);
    expect(errors()).toEqual([]);
    const base = getReview("d")!.baseline;
    expect(base).toContain("Second rule changed.");
    expect(base).toContain("First rule here.");
    expect(base).toContain("Third rule here.");
  });

  it("1. a recompute keeps the selection on the selected change while its id still exists", async () => {
    const { recompute } = await import("./service");
    const shown = setUp();
    useReview.setState((s) => ({ byDoc: { d: { ...s.byDoc.d!, focusedId: shown[2]!.id } } }));
    recompute("d");
    expect(getReview("d")!.focusedId).toBe(shown[2]!.id);
    // An edit above renumbers it: the selection follows the same place of the baseline.
    agentWrites(NOW.replace("# Spec", "# The spec"));
    recompute("d");
    const now = getReview("d")!.changes.find((c) => c.id === getReview("d")!.focusedId)!;
    expect(now.baseFrom).toBe(shown[2]!.baseFrom);
  });

  it("2. a stale card never decides a different paragraph with the same text", () => {
    const shown = setUp();
    // The agent puts the second and third paragraphs back: the only "here → changed" left is the first.
    agentWrites(NOW.replace("Second rule changed.", "Second rule here.").replace("Third rule changed.", "Third rule here."));
    reject("d", shown[1]!.id);
    expect(errors()).toEqual([expect.stringMatching(/Look at it again/)]);
    expect(useDocuments.getState().docs[0]!.text).toContain("First rule changed.");
    accept("d", shown[2]!.id);
    expect(getReview("d")!.baseline).toBe(BASE);
  });

  it("3. Accept block after an unrelated edit ABOVE the stack takes every member, with one Undo", async () => {
    const { useUndo } = await import("./undo");
    useUndo.setState({ byDoc: {} });
    const shown = setUp();
    agentWrites(NOW.replace("# Spec", "# The spec"));
    acceptStack("d", shown.map((c) => c.id), "Spec");
    expect(errors()).toEqual([]);
    const base = getReview("d")!.baseline;
    expect(base).toContain("First rule changed.");
    expect(base).toContain("Second rule changed.");
    expect(base).toContain("Third rule changed.");
    expect(getReview("d")!.changes.map((c) => c.newText.trim())).toEqual(["The spec"]);
    expect(useUndo.getState().byDoc.d).toHaveLength(1);
  });

  it("3. Accept remaining decides what was shown: a change that arrived meanwhile stays to review", async () => {
    const { acceptEverything } = await import("./decide");
    const shown = setUp();
    agentWrites(NOW.replace("# Spec", "# The spec"));
    acceptEverything("d", shown.map((c) => c.id));
    expect(errors()).toEqual([]);
    expect(getReview("d")!.changes.map((c) => c.newText.trim())).toEqual(["The spec"]);
  });

  it("3. Reject all reverts what was shown: a change that arrived meanwhile stays", () => {
    const shown = setUp();
    agentWrites(NOW.replace("# Spec", "# The spec"));
    reject("d", "all", shown.map((c) => c.id));
    expect(errors()).toEqual([]);
    expect(useDocuments.getState().docs[0]!.text).toBe(BASE.replace("# Spec", "# The spec"));
  });
});

describe("M9 review fixes 4: an old version on screen", () => {
  it("review keys that change the document do nothing to the live text behind it", async () => {
    const { runReviewCommand } = await import("./shortcuts");
    const { selectItem } = await import("./session");
    const { useVersions } = await import("../versions/store");
    const shown = setUp();
    selectItem("d", shown[0]!.id);
    useVersions.setState({ viewing: { d: { snapshot: { id: 1, name: null, cause: "manual", inserted_at: "", size: 0, content: BASE } } } });
    try {
      expect(runReviewCommand("change_accept")).toBe(true);
      expect(runReviewCommand("change_reject")).toBe(true);
      expect(getReview("d")!.baseline).toBe(BASE);
      expect(useDocuments.getState().docs[0]!.text).toBe(NOW);
      expect(useUi.getState().notices.at(-1)?.message).toMatch(/old version/);
    } finally {
      useVersions.setState({ viewing: {} });
    }
  });
});
