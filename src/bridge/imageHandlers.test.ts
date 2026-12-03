import { beforeEach, describe, expect, it, vi } from "vitest";

const { importImage } = vi.hoisted(() => ({ importImage: vi.fn() }));

// Every file is `direct` unless a test puts it in `modes`.
const modes = new Map<string, string>();
vi.mock("../features/policy/ipc", () => ({
  policyIpc: {
    mode: async (path: string) => ({ mode: modes.get(path) ?? "direct", requested: modes.get(path) ?? "direct", source: "default", rule: null, root: null, rel: null, in_git: false, policy_error: null, policy_file: null, frontmatter: null, note: null }),
    setMode: async () => undefined,
  },
  auditIpc: { summary: async () => ({ trusted: true, root: null, files: [] }) },
}));

vi.mock("../lib/ipc", () => ({
  errorMessage: (e: unknown) => (e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e)),
  imageIpc: { import: importImage },
  ipc: {
    readFile: async () => ({ content: "", mtime_ms: 1 }),
    writeFile: async () => 2,
    pathKind: async () => "missing",
    recentsAdd: async () => undefined,
    recentsRemove: async () => undefined,
    recentsList: async () => [],
    draftList: async () => [],
    draftSave: async () => undefined,
  },
}));

const { handlers } = await import("./handlers");
const { useDocuments } = await import("../stores/documents");
const { useFolder } = await import("../stores/folder");

function seed(path: string | null, text = "# T\n\nbody\n") {
  useDocuments.setState({ docs: [{ id: "d1", kind: path ? "file" : "draft", path, text, savedText: text, view: "source", status: "ready", saveError: null }], activeId: "d1" });
}

beforeEach(() => {
  importImage.mockReset();
  useFolder.setState({ folder: "/proj" });
});

describe("insert_image", () => {
  it("copies a local file and inserts the relative link", async () => {
    seed("/proj/a.md");
    importImage.mockResolvedValue({ link: "a.assets/pic.png", path: "/proj/a.assets/pic.png", copied: true });
    const out = (await handlers.insert_image!({ source: "/tmp/pic.png", alt: "A picture" })) as string;
    expect(importImage).toHaveBeenCalledWith("/proj/a.md", "/tmp/pic.png", true);
    expect(useDocuments.getState().docs[0]!.text).toBe("# T\n\nbody\n\n![A picture](a.assets/pic.png)\n");
    expect(out).toContain("![A picture](a.assets/pic.png)");
  });

  it("resolves a relative source against the open folder and defaults the alt text", async () => {
    seed("/proj/a.md");
    importImage.mockResolvedValue({ link: "a.assets/shot.png", path: "/proj/a.assets/shot.png", copied: true });
    await handlers.insert_image!({ source: "pics/shot.png", position: "start" });
    expect(importImage).toHaveBeenCalledWith("/proj/a.md", "/proj/pics/shot.png", true);
    expect(useDocuments.getState().docs[0]!.text.startsWith("![shot](a.assets/shot.png)")).toBe(true);
  });

  it("keeps an image a block of its own when inserted between lines", async () => {
    seed("/proj/a.md", "# T\nintro line\nnext line\n\nlast\n");
    importImage.mockResolvedValue({ link: "a.assets/p.png", path: "/proj/a.assets/p.png", copied: true });
    await handlers.insert_image!({ source: "/tmp/p.png", alt: "P", position: "after_line", line: 2 });
    expect(useDocuments.getState().docs[0]!.text).toBe("# T\nintro line\n\n![P](a.assets/p.png)\n\nnext line\n\nlast\n");
    seed("/proj/a.md", "# T\n\nbody\n");
    await handlers.insert_image!({ source: "/tmp/p.png", alt: "P", position: "after_line", line: 2 });
    expect(useDocuments.getState().docs[0]!.text).toBe("# T\n\n![P](a.assets/p.png)\nbody\n".replace("\nbody", "\n\nbody"));
  });

  it("passes web addresses through to be downloaded", async () => {
    seed("/proj/a.md");
    importImage.mockResolvedValue({ link: "a.assets/x.png", path: "/proj/a.assets/x.png", copied: true });
    await handlers.insert_image!({ source: "https://example.com/x.png" });
    expect(importImage).toHaveBeenCalledWith("/proj/a.md", "https://example.com/x.png", true);
  });

  it("explains that a draft has no folder", async () => {
    seed(null);
    await expect(handlers.insert_image!({ source: "/tmp/pic.png" })).rejects.toThrow(/draft|save/i);
    expect(importImage).not.toHaveBeenCalled();
  });

  it("reports a failed copy and leaves the document alone", async () => {
    seed("/proj/a.md");
    importImage.mockRejectedValue({ kind: "invalid", message: "that is not a PNG" });
    await expect(handlers.insert_image!({ source: "/tmp/x.txt" })).rejects.toThrow(/not a PNG/);
    expect(useDocuments.getState().docs[0]!.text).toBe("# T\n\nbody\n");
  });
});
