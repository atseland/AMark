// @vitest-environment jsdom
/** Replies in the real Formatted view: markers stay as written, and a reply stays with its thread. */
import { afterEach, describe, expect, it } from "vitest";
import { openFormatted, typeAfter, type Harness } from "../editor/formattedHarness";
import { makeFormattedCommentBackend, pmComments } from "./formattedPlugin";
import { addReplyRaw } from "./markers";

let open: Harness | null = null;
afterEach(async () => {
  await open?.unmount();
  open = null;
});

const DOC =
  '# Title\n\n<!--amark: {"author":"Ann","time":"t"}@@Q-->Start **bold**<!--amark-end--> tail\n\n- <!--amark: two--><!--amark-reply: r-->item<!--amark-end-->\n\nEmpty <!--amark: e--><!--amark-end--> anchor and **<!--amark: inside-->strong<!--amark-end--> words**.\n\nplain\n';

describe("comment threads in the Formatted view", () => {
  it("reads the threads; an edit elsewhere leaves every marker as written", async () => {
    open = await openFormatted(DOC);
    expect(pmComments(open.view.state.doc).map((c) => c.body)).toEqual(["Q", "two", "e", "inside"]);
    open.flush();
    expect(open.reported).toEqual([]);
    typeAfter(open.view, "plain", "!");
    open.flush();
    expect(open.text()).toBe(DOC.replace("plain", "plain!"));
  });

  it("a reply inside bold text stays with its thread in the file", async () => {
    const md = "and **<!--amark: inside-->strong<!--amark-end--> words**.\n";
    open = await openFormatted(md);
    const view = open.view;
    makeFormattedCommentBackend(() => view).reply(pmComments(view.state.doc)[0]!, { body: "yes" });
    open.flush();
    expect(open.text()).toBe("and **<!--amark: inside--><!--amark-reply: yes-->strong<!--amark-end--> words**.\n");
  });

  it.each([0, 1, 2, 3])("a reply to thread %i writes what the text-level reply writes", async (n) => {
    open = await openFormatted(DOC);
    const view = open.view;
    const c = pmComments(view.state.doc)[n]!;
    expect(makeFormattedCommentBackend(() => view).reply(c, { author: "B", time: "t", body: "yes" })).toBe(true);
    open.flush();
    expect(open.text()).toBe(addReplyRaw(DOC, `c${n + 1}`, { author: "B", time: "t", body: "yes" }));
  });
});
