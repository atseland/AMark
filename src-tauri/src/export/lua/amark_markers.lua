-- AMark export filter: turns the HTML-comment markers AMark keeps in Markdown into Word
-- comments (with author, date and replies) and Word tracked changes.
--
-- Markers (one marker is one HTML comment, inline or alone on a line):
--   <!--amark: {"author":"A","time":"ISO"}@@body-->anchored text<!--amark-end-->
--   <!--amark-reply: {"author":"B","time":"ISO"}@@body-->     (answers the comment before it)
--   <!--amark-ins-->inserted<!--amark-end-ins-->
--   <!--amark-del-->deleted<!--amark-end-del-->
--   <!--amark-ins: {"author":"A","time":"ISO"}-->  (also del) the change's own author and time;
--                          without it the exporting user and the export time are used.
-- Bodies escape a line break as \n and a backslash as \\. A payload without "@@" is just the body.
-- Comment bodies are inline Markdown: bold, italic, code, links and line breaks become real runs.
--
-- Environment (set by AMark):
--   AMARK_EXPORT_FORMAT    docx | html | pdf
--   AMARK_EXPORT_COMMENTS  1 to keep comments, otherwise they are dropped (anchored text stays)
--   AMARK_EXPORT_TC        1 to keep tracked changes, otherwise insertions are accepted and
--                          deletions dropped
--   AMARK_AUTHOR           author used when a payload has none
--   AMARK_THREAD_MANIFEST  path to write [{"id":N,"parent":M}] reply links to (for Word threading)
--
-- For docx the filter emits pandoc's own comment / insertion / deletion spans, which its writer
-- renders as w:comment* and w:ins / w:del. For html and pdf, comments become numbered notes and
-- tracked changes become <ins>/<del> (html) or underline / strike-out (pdf).

local FORMAT = os.getenv("AMARK_EXPORT_FORMAT") or "docx"
local KEEP_COMMENTS = os.getenv("AMARK_EXPORT_COMMENTS") == "1"
local KEEP_TC = os.getenv("AMARK_EXPORT_TC") == "1"
local DEFAULT_AUTHOR = os.getenv("AMARK_AUTHOR")
if DEFAULT_AUTHOR == nil or DEFAULT_AUTHOR == "" then DEFAULT_AUTHOR = "AMark" end
local MANIFEST = os.getenv("AMARK_THREAD_MANIFEST")
local DOCX = FORMAT == "docx"
local EXPORT_TIME = os.date("!%Y-%m-%dT%H:%M:%SZ")

-- ---------------------------------------------------------------- marker parsing

local function trim(s) return (s:gsub("^%s+", ""):gsub("%s+$", "")) end

-- The marker prefix, as in `src/marker_grammar`.
local PREFIX = "amark"

--- What follows `<!--` and the marker prefix, or nil.
local function after_prefix(t)
  local head = "<!--" .. PREFIX
  if t:sub(1, #head) == head then return t:sub(#head + 1) end
  return nil
end

--- Returns kind ("open" | "reply" | "end" | "ins" | "del" | "end-ins" | "end-del") and payload.
--- For "ins" and "del" the payload is the JSON after the marker name, or "". Other comments, a
--- citation comment (`amark-cite`) among them, give nil.
local function classify(html)
  local t = after_prefix(trim(html))
  if not t then return nil end
  if t == "-end-->" then return "end" end
  for _, k in ipairs({ "ins", "del" }) do
    local rest = t:match("^%-" .. k .. "(.-)%-%->$")
    if rest and (rest == "" or rest:match("^[:%s]")) then
      return k, trim((rest:gsub("^:", "")))
    end
  end
  if t == "-end-ins-->" then return "end-ins" end
  if t == "-end-del-->" then return "end-del" end
  local body = t:match("^%-reply:%s?(.*)%-%->$")
  if body then return "reply", body end
  body = t:match("^:%s?(.*)%-%->$")
  if body then return "open", body end
  return nil
end

local function unescape(body)
  return (body:gsub("\\(.)", function(c)
    if c == "n" then return "\n" end
    if c == "\\" then return "\\" end
    return "\\" .. c
  end))
end

--- An ISO 8601 date and time as Word accepts it, else nil.
local function valid_time(v)
  if type(v) ~= "string" then return nil end
  if v:match("^%d%d%d%d%-%d%d%-%d%dT%d%d:%d%d:%d%d[%.%d]*Z?$") or v:match("^%d%d%d%d%-%d%d%-%d%dT%d%d:%d%d:%d%d[%.%d]*[%+%-]%d%d:%d%d$") then
    return v
  end
  return nil
end

--- The `{"author","time"}` object a marker payload starts with (up to "@@" if there is one).
local function metadata(payload)
  if payload == nil or payload:sub(1, 1) ~= "{" then return nil end
  local at = payload:find("@@", 1, true)
  local json = at and payload:sub(1, at - 1) or payload
  local ok, obj = pcall(function() return pandoc.json.decode(json) end)
  if ok and type(obj) == "table" then return obj, at end
  return nil
end

local function author_of(meta)
  if meta and type(meta.author) == "string" and trim(meta.author) ~= "" then return meta.author end
  return DEFAULT_AUTHOR
end

--- Splits a payload into author, time and body text.
local function decode(payload)
  -- `@@` splits metadata from the body only when a JSON object stands on its left (the editor's
  -- grammar); an anonymous body that merely contains `@@` stays whole.
  local meta, at = metadata(payload)
  if meta and at then
    return author_of(meta), valid_time(meta.time), unescape(payload:sub(at + 2))
  end
  return DEFAULT_AUTHOR, nil, unescape(payload)
end

-- ---------------------------------------------------------------- comment bodies

local function safe_target(url)
  local l = url:lower()
  return l:match("^https?://") ~= nil or l:match("^mailto:") ~= nil
end

--- Only plain text formatting survives: images become their text (pandoc must not fetch or embed
--- anything a comment names), links keep web and mail addresses only, raw markup is literal.
local function clean_inlines(inlines)
  local out = pandoc.List()
  for _, el in ipairs(inlines) do
    if el.tag == "Image" then
      out:extend(clean_inlines(el.caption))
    elseif el.tag == "Link" then
      local inner = clean_inlines(el.content)
      if safe_target(el.target) then out:insert(pandoc.Link(inner, el.target)) else out:extend(inner) end
    elseif el.tag == "Strong" or el.tag == "Emph" or el.tag == "Strikeout" then
      el.content = clean_inlines(el.content)
      out:insert(el)
    elseif el.tag == "Str" or el.tag == "Space" or el.tag == "Code" then
      out:insert(el)
    elseif el.tag == "SoftBreak" then
      out:insert(pandoc.Space())
    elseif el.tag == "LineBreak" then
      out:insert(el)
    elseif el.tag == "RawInline" then
      out:insert(pandoc.Str(el.text))
    elseif el.content then
      out:extend(clean_inlines(el.content))
    elseif el.text then
      out:insert(pandoc.Str(el.text))
    end
  end
  return out
end

--- One line of a comment as inlines. The "x " in front keeps "- item", "# 1" or "1. x" text.
local function line_inlines(line)
  local ok, doc = pcall(pandoc.read, "x " .. line, "commonmark-raw_html+strikeout")
  local b = ok and #doc.blocks == 1 and doc.blocks[1] or nil
  if not b or (b.tag ~= "Para" and b.tag ~= "Plain") then return pandoc.List({ pandoc.Str(line) }) end
  local content = pandoc.List(b.content)
  local first = content[1]
  if not first or first.tag ~= "Str" or first.text ~= "x" then return pandoc.List({ pandoc.Str(line) }) end
  content:remove(1)
  if content[1] and content[1].tag == "Space" then content:remove(1) end
  return clean_inlines(content)
end

local function body_inlines(text)
  local out = pandoc.List()
  local first = true
  for line in (text .. "\n"):gmatch("(.-)\n") do
    if not first then out:insert(pandoc.LineBreak()) end
    first = false
    if trim(line) ~= "" then out:extend(line_inlines(trim(line))) end
  end
  return out
end

-- ---------------------------------------------------------------- marker tokens
-- Rust replaces each marker comment with a token so that pandoc's reader (which has raw_html on:
-- the docx / typst writers drop raw HTML, the HTML export is sanitised in Rust) cannot touch it:
-- Rust replaces each marker with the token
-- `amark<nonce>m<hex of the marker text>x`; the first two stages below turn tokens back into
-- RawInline markers, and paragraphs that hold only markers into RawBlocks (what a comment on a
-- line of its own used to be), so the stages after them see exactly what they always saw.

local NONCE = os.getenv("AMARK_MARKER_NONCE") or ""
local TOKEN = "amark" .. NONCE .. "m(%x+)x"

local function unhex(h)
  return (h:gsub("%x%x", function(x) return string.char(tonumber(x, 16)) end))
end

local function restore_text(s)
  return (s:gsub(TOKEN, function(h) return unhex(h) end))
end

--- Splits a Str around marker tokens: text stays Str, markers become RawInline html.
local function restore_str(el)
  if NONCE == "" or not el.text:find("amark" .. NONCE .. "m", 1, true) then return nil end
  local out = pandoc.List()
  local pos = 1
  while true do
    local s, e, h = el.text:find(TOKEN, pos)
    if not s then break end
    if s > pos then out:insert(pandoc.Str(el.text:sub(pos, s - 1))) end
    out:insert(pandoc.RawInline("html", unhex(h)))
    pos = e + 1
  end
  if pos <= #el.text then out:insert(pandoc.Str(el.text:sub(pos))) end
  return out
end

local function restore_code(el)
  if NONCE == "" then return nil end
  local t = restore_text(el.text)
  if t ~= el.text then el.text = t; return el end
  return nil
end

local function only_markers(b)
  if b.tag ~= "Para" and b.tag ~= "Plain" then return false end
  local seen = false
  for _, i in ipairs(b.content) do
    if i.tag == "RawInline" and (i.format == "html" or i.format == "HTML") and classify(i.text) then
      seen = true
    elseif i.tag ~= "SoftBreak" and i.tag ~= "Space" and i.tag ~= "LineBreak" then
      return false
    end
  end
  return seen
end

local function markers_to_blocks(blocks)
  local out = pandoc.List()
  for _, b in ipairs(blocks) do
    if only_markers(b) then
      for _, i in ipairs(b.content) do
        if i.tag == "RawInline" then out:insert(pandoc.RawBlock("html", i.text)) end
      end
    else
      out:insert(b)
    end
  end
  return out
end

-- ---------------------------------------------------------------- state (document order)

local next_comment_id = 0
local next_change_id = 1000
local groups = {}        -- open comment groups, innermost last: {ids = {...}}
local last_group = nil   -- group the next reply attaches to
local notes = {}         -- html / pdf: {n, author, time, text, reply}
local thread_links = {}  -- {id, parent}
local mode = nil         -- "ins" | "del" while a tracked change is open across blocks
local mode_meta = nil    -- that change's own author / time, when its marker carries them

local function comment_start(id, author, time, body)
  local kv = { { "id", tostring(id) }, { "author", author } }
  if time then kv[#kv + 1] = { "date", time } end
  return pandoc.Span(body_inlines(body), pandoc.Attr("", { "comment-start" }, kv))
end

local function comment_end(id)
  return pandoc.Span({}, pandoc.Attr("", { "comment-end" }, { { "id", tostring(id) } }))
end

local function note_mark(n)
  return pandoc.Superscript({ pandoc.Str("[" .. n .. "]") })
end

local function change_span(kind, content)
  if DOCX then
    next_change_id = next_change_id + 1
    return pandoc.Span(content, pandoc.Attr("", { kind == "ins" and "insertion" or "deletion" }, {
      { "id", tostring(next_change_id) }, { "author", author_of(mode_meta) },
      { "date", (mode_meta and valid_time(mode_meta.time)) or EXPORT_TIME },
    }))
  end
  if FORMAT == "html" then
    local tag = kind == "ins" and "ins" or "del"
    local out = pandoc.List({ pandoc.RawInline("html", "<" .. tag .. ">") })
    out:extend(content)
    out:insert(pandoc.RawInline("html", "</" .. tag .. ">"))
    return out
  end
  if kind == "ins" then return pandoc.Underline(content) end
  return pandoc.Strikeout(content)
end

local function append(target, item)
  if type(item) == "table" and item.tag == nil then
    for _, x in ipairs(item) do target:insert(x) end
  else
    target:insert(item)
  end
end

--- Handles one marker; returns the inlines to emit in its place (possibly none).
local function open_comment(payload)
  local author, time, body = decode(payload)
  local id = next_comment_id
  next_comment_id = next_comment_id + 1
  local group = { ids = { id } }
  groups[#groups + 1] = group
  last_group = group
  if not KEEP_COMMENTS then return {} end
  if DOCX then return { comment_start(id, author, time, body) } end
  notes[#notes + 1] = { n = id + 1, author = author, time = time, text = body, id = id }
  return {}
end

local function reply_comment(payload)
  local author, time, body = decode(payload)
  local id = next_comment_id
  next_comment_id = next_comment_id + 1
  local group = last_group
  if not group then
    group = { ids = {} }
    last_group = group
  end
  local parent = group.ids[1]
  group.ids[#group.ids + 1] = id
  if not KEEP_COMMENTS then return {} end
  if parent then thread_links[#thread_links + 1] = { id = id, parent = parent } end
  if DOCX then
    local out = { comment_start(id, author, time, body) }
    local still_open = false
    for _, g in ipairs(groups) do if g == group then still_open = true end end
    if not still_open then
      -- The anchored range already closed: anchor the reply at this point.
      out[#out + 1] = comment_end(id)
    end
    return out
  end
  notes[#notes + 1] = { n = id + 1, author = author, time = time, text = body, id = id, reply = true }
  return {}
end

local function close_comment()
  local group = table.remove(groups)
  if not group then return {} end
  last_group = group
  if not KEEP_COMMENTS then return {} end
  local out = {}
  if DOCX then
    for _, id in ipairs(group.ids) do out[#out + 1] = comment_end(id) end
  else
    for _, id in ipairs(group.ids) do out[#out + 1] = note_mark(id + 1) end
  end
  return out
end

-- ---------------------------------------------------------------- inline pass

--- Rewrites one block's inlines. `mode` carries an open ins/del across block boundaries.
local function process_inlines(inlines)
  local out = pandoc.List()
  local buffer = nil   -- inlines collected inside an open ins/del
  local function sink() return buffer or out end
  local function close_change()
    if buffer then
      if #buffer > 0 then
        if mode == "ins" and not KEEP_TC then
          out:extend(buffer) -- accept the insertion
        elseif mode == "del" and not KEEP_TC then
          -- accept the deletion: the text goes away
        else
          append(out, change_span(mode, buffer))
        end
      end
      buffer = nil
    end
  end
  if mode then buffer = pandoc.List() end
  for _, el in ipairs(inlines) do
    local handled = false
    if el.tag == "RawInline" and (el.format == "html" or el.format == "HTML") then
      local kind, payload = classify(el.text)
      if kind then
        handled = true
        if kind == "open" then
          for _, x in ipairs(open_comment(payload)) do append(sink(), x) end
        elseif kind == "reply" then
          for _, x in ipairs(reply_comment(payload)) do append(sink(), x) end
        elseif kind == "end" then
          for _, x in ipairs(close_comment()) do append(sink(), x) end
        elseif kind == "ins" or kind == "del" then
          close_change()
          mode = kind
          mode_meta = metadata(payload)
          buffer = pandoc.List()
        elseif kind == "end-ins" or kind == "end-del" then
          close_change()
          mode = nil
        end
      end
    end
    if not handled then sink():insert(el) end
  end
  close_change()
  -- A change still open at the end of the block stays open for the next one (buffer restarts there).
  return out
end

local function process_block(b)
  b.content = process_inlines(b.content)
  return b
end

-- ---------------------------------------------------------------- block pass

local function is_marker_block(b)
  return b.tag == "RawBlock" and (b.format == "html" or b.format == "HTML") and classify(b.text) ~= nil
end

local function has_inlines(b)
  return b.tag == "Para" or b.tag == "Plain" or b.tag == "Header"
end

--- Pandoc splits block-level comments off as RawBlocks. Move each into the neighbouring text
--- block so the inline pass sees the markers in document order: openers go to the start of the
--- next text block, closers to the end of the previous one.
local function normalise_blocks(blocks)
  local out = pandoc.List()
  local pending = {}
  local function flush_into(b)
    if #pending > 0 then
      local content = pandoc.List(pending)
      content:extend(b.content)
      b.content = content
      pending = {}
    end
  end
  local last_text = nil
  for _, b in ipairs(blocks) do
    if is_marker_block(b) then
      local kind = classify(b.text)
      if kind == "end" or kind == "end-ins" or kind == "end-del" then
        if last_text then
          last_text.content:insert(pandoc.RawInline("html", b.text))
        else
          pending[#pending + 1] = pandoc.RawInline("html", b.text)
        end
      else
        pending[#pending + 1] = pandoc.RawInline("html", b.text)
      end
    else
      if has_inlines(b) then
        flush_into(b)
        last_text = b
      end
      out:insert(b)
    end
  end
  -- Markers with no text block to join (end of a container): keep them as a Plain so the state
  -- machine still sees them.
  if #pending > 0 then out:insert(pandoc.Plain(pending)) end
  return out
end

local function inline_stage_blocks(blocks) return normalise_blocks(blocks) end

-- ---------------------------------------------------------------- notes (html / pdf)

local function notes_section()
  if DOCX or not KEEP_COMMENTS or #notes == 0 then return nil end
  local items = pandoc.List()
  for _, n in ipairs(notes) do
    local head = (n.reply and "Reply by " or "") .. n.author
    if n.time then head = head .. " (" .. n.time .. ")" end
    local inlines = pandoc.List({ pandoc.Strong({ pandoc.Str("[" .. n.n .. "]") }), pandoc.Space(),
      pandoc.Emph({ pandoc.Str(head .. ":") }), pandoc.Space() })
    inlines:extend(body_inlines(n.text))
    items:insert({ pandoc.Plain(inlines) })
  end
  return pandoc.List({ pandoc.Header(2, { pandoc.Str("Comments") }), pandoc.BulletList(items) })
end

local function write_manifest()
  if not MANIFEST or MANIFEST == "" then return end
  local f = io.open(MANIFEST, "w")
  if not f then return end
  local parts = {}
  for _, l in ipairs(thread_links) do
    parts[#parts + 1] = string.format('{"id":%d,"parent":%d}', l.id, l.parent)
  end
  f:write("[" .. table.concat(parts, ",") .. "]")
  f:close()
end

-- ---------------------------------------------------------------- nothing but staged files
--
-- The last word on what pandoc may read. AMark resolves the document's images before pandoc runs
-- (`export/stage.rs`), but that is done with another Markdown parser, and the two do not agree on
-- everything (pandoc reads Markdown inside `<div>` / `<span>`, for one). This pass works on
-- pandoc's own document, so there is nothing to disagree about:
--  * an image is kept only when it names a staged file (a bare file name: pandoc runs in the
--    staging folder and that is its only resource path); any other becomes its alt text, so the
--    writer never opens a path or fetches a URL the document chose;
--  * raw HTML tags that make `--embed-resources` load something (`src`, `poster`, `data`, a
--    stylesheet `href`, `url(...)`, ...) are dropped, and so are `<script>` / `<style>` blocks.

local function staged_name(src)
  return src:match("^[%w][%w%._%-]*$") ~= nil and not src:find("..", 1, true)
end

local function guard_image(el)
  if staged_name(el.src) then return nil end
  return el.caption
end

local LOADING_ATTRS = { "src", "srcset", "poster", "data", "background", "xlink:href", "code", "codebase",
  "archive", "manifest", "action", "formaction", "icon", "lowsrc", "dynsrc", "longdesc", "profile", "usemap" }
local DROPPED_TAGS = { script = true, style = true, link = true, base = true, meta = true, iframe = true,
  frame = true, frameset = true, object = true, embed = true, applet = true }

local function has_attr(tag, name)
  return tag:find("[%s\"'/]" .. name:gsub("%p", "%%%0") .. "%s*=") ~= nil
end

local function guard_tag(tag)
  if tag:sub(1, 4) == "<!--" then return tag end
  local low = tag:lower()
  local name = low:match("^<%s*/?%s*([%w:%-]+)")
  if not name or DROPPED_TAGS[name] then return "" end
  for _, a in ipairs(LOADING_ATTRS) do
    if has_attr(low, a) then return "" end
  end
  if name ~= "a" and has_attr(low, "href") then return "" end
  if low:find("url%s*%(") or low:find("@import") or low:find("\\") then return "" end
  return tag
end

local function guard_raw(el)
  if el.format ~= "html" and el.format ~= "HTML" then return nil end
  local low = el.text:lower()
  -- A whole block of script or style: its text is code, not content.
  if low:find("<%s*script") or low:find("<%s*style") then
    if el.tag == "RawBlock" then return {} end
    return pandoc.RawInline("html", "")
  end
  local cleaned = el.text:gsub("<[^>]*>", guard_tag)
  -- Whatever is left of a tag that never closed.
  cleaned = cleaned:gsub("<[^>]*$", function(rest) if rest:sub(1, 4) == "<!--" then return rest end return "" end)
  if cleaned == el.text then return nil end
  if el.tag == "RawBlock" then return pandoc.RawBlock("html", cleaned) end
  return pandoc.RawInline("html", cleaned)
end

-- ---------------------------------------------------------------- citation comments
-- A citation footnote (M5c) ends with `<!-- amark-cite {...} -->`, which ties it to a page captured
-- on this machine. It is AMark's own bookkeeping: the exported footnote is an ordinary one, so the
-- comment goes, with the white space in front of it.

local function is_citation_comment(el)
  return (el.t == "RawInline" or el.t == "RawBlock") and (el.format == "html" or el.format == "HTML")
    and el.text:find("^%s*<!%-%-%s*amark%-cite%s.-%-%->%s*$") ~= nil
end

local function drop_citation_comments(inlines)
  local out = pandoc.List()
  local dropped = false
  for _, el in ipairs(inlines) do
    if is_citation_comment(el) then
      dropped = true
      while #out > 0 and (out[#out].t == "Space" or out[#out].t == "SoftBreak") do out:remove(#out) end
    else
      out:insert(el)
    end
  end
  if dropped then return out end
  return nil
end

local function drop_citation_blocks(el)
  if is_citation_comment(el) then return {} end
  return nil
end

-- Comment ids in html / pdf notes are numbered by their open marker, replies included.
return {
  { Inlines = drop_citation_comments, RawBlock = drop_citation_blocks },
  { Str = restore_str, Code = restore_code, CodeBlock = restore_code },
  { Blocks = markers_to_blocks },
  { Blocks = inline_stage_blocks },
  {
    traverse = "topdown",
    Para = process_block,
    Plain = process_block,
    Header = process_block,
  },
  {
    Pandoc = function(doc)
      -- Front matter must not inject markup into the page or make pandoc read files / fetch URLs.
      for _, k in ipairs({ "css", "header-includes", "include-before", "include-after", "include-in-header",
        "include-before-body", "include-after-body", "highlight-style", "syntax-definitions", "syntax-definition",
        "reference-doc", "reference-odt", "bibliography", "csl", "citation-abbreviations", "template",
        "filters", "lua-filter", "metadata-file", "document-css", "math", "mathjax", "katex", "mathml" }) do
        doc.meta[k] = nil
      end
      -- Close ranges that never got an end marker so Word does not see a dangling start.
      if DOCX and KEEP_COMMENTS and #groups > 0 then
        local tail = pandoc.List()
        for i = #groups, 1, -1 do
          for _, id in ipairs(groups[i].ids) do tail:insert(comment_end(id)) end
        end
        doc.blocks:insert(pandoc.Plain(tail))
      end
      local extra = notes_section()
      if extra then doc.blocks:extend(extra) end
      write_manifest()
      return doc
    end,
  },
  -- Last, over everything the passes above produced (and the metadata).
  { Image = guard_image, RawInline = guard_raw, RawBlock = guard_raw },
}
