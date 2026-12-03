/**
 * The names of the in-file comment and change markers: the one place on the TypeScript side that
 * knows their prefix (the Rust side: `src-tauri/src/marker_grammar`, the export filter:
 * `export/lua/amark_markers.lua`; all are tested against `marker_grammar/fixtures/markers.json`).
 *
 *   <!--amark: payload-->anchored<!--amark-end-->      <!--amark-reply: payload-->
 *   <!--amark-ins-->new<!--amark-end-ins-->            <!--amark-del-->old<!--amark-end-del-->
 *   <!--amark-ins: {json}-->                           <!--amark-del: {json}-->
 *
 * The citation comment `<!-- amark-cite {...} -->` (features/sources) is not a marker, with or
 * without the space: every pattern here names what may follow the prefix.
 */
export const PREFIX = "amark";

const OPENING = `<!--${PREFIX}`;

// Regular expression sources (they have no flags of their own; compile where used).

/** A comment's opening or reply marker; groups: `-reply` or nothing, the payload. */
export const OPEN_OR_REPLY = `${OPENING}(-reply)?:[ \\t]?([^\\n]*?)-->`;
/** The marker that ends a commented span. */
export const COMMENT_END = `${OPENING}-end-->`;
/** An opening or reply marker, no groups. */
export const OPEN_OR_REPLY_TOKEN = `${OPENING}(?:-reply)?:[^\\n]*?-->`;
/** Any comment marker, no groups. */
export const COMMENT_TOKEN = `${OPEN_OR_REPLY_TOKEN}|${COMMENT_END}`;
/** Any comment or tracked-change marker, no groups. */
export const ANY_TOKEN = `${COMMENT_TOKEN}|${OPENING}-(?:ins|del)(?:[: \\t][^\\n]*?)?-->|${OPENING}-end-(?:ins|del)-->`;
/** The start of any marker, whether or not it is closed on its line. */
export const MARKER_START = `${OPENING}(?=:|-reply:|-end-->|-(?:ins|del)(?:-->|[: \\t])|-end-(?:ins|del)-->)`;

const ANYWHERE = new RegExp(MARKER_START);

/** Does `text` hold the start of a comment or change marker? (A cheap check before real work.) */
export const hasMarker = (text: string): boolean => ANYWHERE.test(text);

// ---- writing ----

export type ChangeKind = "ins" | "del";

export const commentOpen = (payload: string): string => `<!--${PREFIX}: ${payload}-->`;
export const commentReply = (payload: string): string => `<!--${PREFIX}-reply: ${payload}-->`;
export const END_COMMENT = `<!--${PREFIX}-end-->`;
/** A tracked change's opening marker; `json` (author and time) must not contain `-->`. */
export const changeOpen = (kind: ChangeKind, json?: string): string => (json === undefined ? `<!--${PREFIX}-${kind}-->` : `<!--${PREFIX}-${kind}: ${json}-->`);
export const changeEnd = (kind: ChangeKind): string => `<!--${PREFIX}-end-${kind}-->`;
