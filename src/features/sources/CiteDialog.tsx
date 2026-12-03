/**
 * The picker behind "Cite" and "Pick a captured page": first the captured page, then the quote. A
 * quote is chosen among the page's sentences or typed, and only one the captured text holds can be
 * cited. Everything shown from a page is drawn as text.
 */
import { useEffect, useMemo, useState } from "react";
import { CancelButton, Dialog, DIALOG_BOX } from "../../components/Dialog";
import { Icon } from "../../components/Icon";
import { errorMessage } from "../../lib/ipc";
import { useDocuments } from "../../stores/documents";
import { useLayout } from "../../stores/layout";
import { citationAt, sentencesOf, useCite, writeCite, type CiteRequest } from "./cite";
import { citedSentence } from "./context";
import { sourcesIpc, type QuoteStatus, type Source } from "./ipc";

const when = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
};
const site = (s: Source) => s.site.replace(/^https?:\/\//, "");

const field = "h-8 w-full rounded-md border border-control bg-bg px-2 text-[13px]";

function Pages({ onPick }: { onPick: (s: Source) => void }) {
  const [list, setList] = useState<Source[] | null>(null);
  const [failed, setFailed] = useState("");
  const [query, setQuery] = useState("");
  const close = useCite((s) => s.close);
  useEffect(() => {
    sourcesIpc.list().then(
      (all) => setList([...all].sort((a, b) => b.captured_at.localeCompare(a.captured_at))),
      (e: unknown) => setFailed(errorMessage(e)),
    );
  }, []);
  const q = query.trim().toLowerCase();
  const shown = list?.filter((s) => !q || `${s.title} ${s.final_url || s.url}`.toLowerCase().includes(q)) ?? [];
  return (
    <>
      <label className="flex flex-col gap-1 text-[12px]">
        Find a captured page
        <input data-autofocus className={field} value={query} onChange={(e) => setQuery(e.target.value)} spellCheck={false} />
      </label>
      {failed && (
        <div role="alert" className="text-[12px] text-danger">
          The captured pages could not be listed: {failed}
        </div>
      )}
      {list && !list.length && (
        <div className="flex flex-col items-start gap-2 text-[12px] text-faint">
          No captured pages yet. Open a page in the browser and press “Capture as source”.
          <button
            type="button"
            className="am-btn"
            onClick={() => {
              close();
              useLayout.getState().setVisible("browser", true);
            }}
          >
            Open the browser
          </button>
        </div>
      )}
      <ul className="flex max-h-[44vh] min-h-0 flex-col gap-1.5 overflow-y-auto" aria-label="Captured pages">
        {shown.map((s) => (
          <li key={s.id}>
            <button type="button" data-testid="cite-page" data-source={s.id} onClick={() => onPick(s)} className="am-card block w-full px-2.5 py-1.5 text-left text-[12px] hover:bg-hover">
              <span className="block truncate font-semibold">{s.title.trim() || s.url}</span>
              <span className="block truncate text-faint">
                {site(s)} · captured {when(s.captured_at)} by {s.captured_by === "agent" ? "the agent" : "you"}
              </span>
            </button>
          </li>
        ))}
      </ul>
      {list && list.length > 0 && !shown.length && <div className="text-[12px] text-faint">No captured page matches.</div>}
    </>
  );
}

const CHECK_WORDS: Record<QuoteStatus, string> = { found: "Found on the captured page.", missing: "Not on the captured page.", too_short: "At least 12 characters are needed." };

function Quote({ request, source, onBack }: { request: CiteRequest; source: Source; onBack: () => void }) {
  const close = useCite((s) => s.close);
  const [text, setText] = useState<string | null>(null);
  const [failed, setFailed] = useState("");
  const [quote, setQuote] = useState("");
  const [filter, setFilter] = useState("");
  /** What the captured text says of `of`. */
  const [checked, setChecked] = useState<{ of: string; status: QuoteStatus } | null>(null);
  const [writing, setWriting] = useState(false);

  useEffect(() => {
    sourcesIpc.text(source.id).then(setText, (e: unknown) => setFailed(errorMessage(e)));
  }, [source.id]);

  const words = quote.replace(/\s+/g, " ").trim();
  useEffect(() => {
    if (!words) return;
    let gone = false;
    const timer = window.setTimeout(() => {
      sourcesIpc.checkQuote(source.id, words).then(
        (r) => !gone && setChecked({ of: words, status: r.status }),
        (e: unknown) => !gone && setFailed(errorMessage(e)),
      );
    }, 150);
    return () => {
      gone = true;
      window.clearTimeout(timer);
    };
  }, [source.id, words]);

  const sentences = useMemo(() => sentencesOf(text ?? ""), [text]);
  const f = filter.trim().toLowerCase();
  const shown = sentences.filter((s) => !f || s.toLowerCase().includes(f)).slice(0, 60);
  const status = checked && checked.of === words ? checked.status : null;
  const ready = status === "found" && !writing;

  const cite = async () => {
    if (!ready) return;
    setWriting(true);
    if (await writeCite(request, source, words)) close();
    else setWriting(false);
  };

  return (
    <>
      <div className="text-[12px]">
        <span className="font-semibold">{source.title.trim() || source.url}</span>
        <span className="block truncate font-mono text-faint">{source.final_url || source.url}</span>
      </div>
      <label className="flex flex-col gap-1 text-[12px]">
        Quote from the page
        <textarea
          data-autofocus
          data-testid="cite-quote"
          rows={3}
          className="w-full resize-none rounded-md border border-control bg-bg p-2 text-[13px]"
          value={quote}
          onChange={(e) => setQuote(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && e.metaKey) void cite();
          }}
        />
      </label>
      <div role="status" className="flex min-h-4 items-center gap-1 text-[12px]" data-testid="cite-check">
        {status && <Icon name={status === "found" ? "check" : "alert"} size={12} />}
        {status ? CHECK_WORDS[status] : words ? "Checking…" : "Pick a sentence below, or type the words as the page has them."}
      </div>
      <label className="flex flex-col gap-1 text-[12px]">
        Find in the page
        <input className={field} value={filter} onChange={(e) => setFilter(e.target.value)} spellCheck={false} />
      </label>
      {failed && (
        <div role="alert" className="text-[12px] text-danger">
          The captured page could not be read: {failed}
        </div>
      )}
      <ul className="flex max-h-[26vh] min-h-24 shrink flex-col overflow-y-auto rounded-md border border-line" aria-label="Sentences of the page">
        {shown.map((s) => (
          <li key={s}>
            <button type="button" data-testid="cite-sentence" aria-pressed={words === s} onClick={() => setQuote(s)} className={`block w-full border-l-[3px] px-2 py-1 text-left text-[12px] break-words hover:bg-hover ${words === s ? "border-accent bg-selected" : "border-transparent"}`}>
              {s}
            </button>
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" className="am-btn mr-auto" onClick={onBack}>
          <Icon name="back" size={12} />
          Other page
        </button>
        <CancelButton onClick={close} />
        <button type="button" className="am-btn am-btn-primary" data-testid="cite-confirm" disabled={!ready} onClick={() => void cite()}>
          {request.mode === "insert" ? "Cite" : "Cite this instead"}
        </button>
      </div>
    </>
  );
}

function Open({ request }: { request: CiteRequest }) {
  const close = useCite((s) => s.close);
  const [source, setSource] = useState<Source | null>(null);
  const doc = useDocuments((s) => s.docs.find((d) => d.id === request.docId));
  const start = request.mode === "retarget" ? request.sourceId : undefined;
  useEffect(() => {
    if (start) void sourcesIpc.get(start).then((s) => s && setSource(s), () => undefined);
  }, [start]);
  const cited = request.mode === "retarget" ? citationAt(request.docId, request.label) : undefined;
  const sentence = cited && doc && cited.refs[0] ? citedSentence(doc.text, cited.refs[0].from) : "";
  const title = request.mode === "insert" ? "Cite a captured page" : "Pick a captured page";
  return (
    <Dialog label={title} onClose={close} className={DIALOG_BOX} testId="cite-dialog">
      <h2 className="text-[14px] font-semibold">{title}</h2>
      {sentence && <p className="text-[12px] break-words">For the sentence “{sentence}”</p>}
      {source ? (
        <Quote key={source.id} request={request} source={source} onBack={() => setSource(null)} />
      ) : (
        <>
          <Pages onPick={setSource} />
          <div className="flex justify-end">
            <CancelButton onClick={close} />
          </div>
        </>
      )}
    </Dialog>
  );
}

export function CiteDialog() {
  const request = useCite((s) => s.request);
  return request ? <Open request={request} /> : null;
}
