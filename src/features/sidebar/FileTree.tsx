/**
 * The file tree: one tab stop; arrows, Home / End and letters move; Right / Left unfold and fold;
 * Return opens; F2 renames; ⌘⌫ moves to the Trash. The same actions are in the "⋯" button of the
 * row that is hovered or focused, and in its context menu (right click, or ⇧F10).
 */
import { Fragment, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { matches, formatKey, mainKey } from "../../app/keymap";
import { Icon } from "../../components/Icon";
import { IconButton } from "../../components/IconButton";
import { PopupMenu, type PopupItem } from "../../components/PopupMenu";
import { ipc, type TreeNode } from "../../lib/ipc";
import { dirname, isInside, isMarkdownPath } from "../../lib/paths";
import { useDocuments } from "../../stores/documents";
import { newCommitsLabel, MODES } from "../policy/store";
import { useModes } from "../policy/treeModes";
import { folderOpenCount, openCount, openWords, useKnownPaths, useOpenFiles, type FileOpen } from "./openCounts";
import type { ModeInfo } from "../policy/ipc";
import { createNamed, newFile, renameNode, trashNode } from "./fileActions";
import { treeKey, typeAhead, visibleRows } from "./tree";
import { useTreeUi } from "./treeStore";

interface MenuState {
  node: TreeNode;
  anchor: HTMLElement;
  /** Set for a context menu; without it the menu hangs under the "⋯" button. */
  point?: { x: number; y: number };
}

export function FileTree({ root }: { root: TreeNode }) {
  const expanded = useTreeUi((s) => s.expanded);
  const current = useTreeUi((s) => s.current);
  const renaming = useTreeUi((s) => s.renaming);
  const creating = useTreeUi((s) => s.creating);
  const wanted = useTreeUi((s) => s.wanted);
  const { setExpanded, setCurrent, rename, want } = useTreeUi.getState();
  const [menu, setMenu] = useState<MenuState | null>(null);
  const list = useRef<HTMLUListElement>(null);
  const activePath = useDocuments((s) => s.docs.find((d) => d.id === s.activeId)?.path);
  const openFile = useDocuments((s) => s.openFile);
  const openIn = useOpenFiles();
  const known = useKnownPaths();

  const rows = visibleRows(root, expanded);
  const modeOfRow = useModes(rows.filter((r) => !r.node.is_dir).map((r) => r.node.path), root);
  const shown = (path: string | null | undefined) => !!path && rows.some((r) => r.node.path === path);
  // The row Tab lands on: where the keyboard was, else the open document, else the first.
  const stop = shown(current) ? current : shown(activePath) ? activePath : (rows[0]?.node.path ?? null);

  const element = (path: string) => Array.from(list.current?.querySelectorAll<HTMLElement>("[data-path]") ?? []).find((e) => e.dataset.path === path);

  useEffect(() => {
    if (wanted === null) return;
    const el = element(wanted);
    if (!el) return;
    el.focus();
    want(null);
  });

  // A name being typed for a folder that is no longer shown (another folder was opened) is dropped.
  useEffect(() => {
    if (creating && !isInside(root.path, creating.dir)) useTreeUi.getState().endCreate();
  }, [root.path, creating]);

  const focusRow = (path: string) => {
    setCurrent(path);
    element(path)?.focus();
  };
  const activate = (node: TreeNode) => {
    if (node.is_dir) setExpanded(node.path, !expanded.has(node.path));
    else void openFile(node.path);
  };
  const trash = async (node: TreeNode) => {
    const at = rows.findIndex((r) => r.node.path === node.path);
    // The row after it (past what a folder holds), else the one before.
    const next = rows.slice(at + 1).find((r) => r.depth <= (rows[at]?.depth ?? 0)) ?? rows[at - 1];
    if ((await trashNode(node)) && next) want(next.node.path);
  };
  const finishRename = async (node: TreeNode, name: string, how: NameEnd) => {
    rename(null);
    const path = await renameNode(node, how === "escape" ? node.name : name);
    if (how !== "blur") want(path);
  };
  /** The new file is created on Return, or on leaving the field with a name the user typed. */
  const finishCreate = async (name: string, how: NameEnd) => {
    const { creating: at, create, endCreate } = useTreeUi.getState();
    if (!at) return;
    endCreate();
    // Where the keyboard goes when nothing was made: the folder's row, else the tree's tab stop.
    const back = () => how !== "blur" && want(shown(at.dir) ? at.dir : (stop ?? null));
    if (how === "escape" || (how === "blur" && name.trim() === at.name)) return void back();
    const path = await createNamed(at.dir, name);
    if (path === "taken") return how === "enter" ? create(at.dir, name.trim()) : undefined;
    if (path === null) return void back();
    if (how === "enter") want(path);
    await openFile(path, { activate: how === "enter" });
  };

  const onKey = (e: KeyboardEvent<HTMLElement>, node: TreeNode, at: number) => {
    // Keys typed in the rename field or on the row's button are theirs.
    if (e.target !== e.currentTarget) return;
    const stopIt = () => {
      e.preventDefault();
      e.stopPropagation();
    };
    if (matches(e, "tree_rename")) return stopIt(), rename(node.path);
    if (matches(e, "tree_trash")) return stopIt(), void trash(node);
    if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
      stopIt();
      const r = e.currentTarget.getBoundingClientRect();
      return setMenu({ node, anchor: e.currentTarget, point: { x: r.left + 24, y: r.bottom } });
    }
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "Enter" || e.key === " ") return stopIt(), activate(node);
    const action = treeKey(rows, at, e.key, expanded);
    if (action) {
      stopIt();
      if ("focus" in action) focusRow(action.focus);
      else setExpanded("expand" in action ? action.expand : action.collapse, "expand" in action);
    } else if (e.key.startsWith("Arrow")) stopIt();
    else if (e.key.length === 1) {
      const to = typeAhead(rows, at, e.key);
      if (to) {
        stopIt();
        focusRow(to);
      }
    }
  };

  const items = (node: TreeNode): PopupItem[] => [
    ...(node.is_dir
      ? [{ key: "new", label: "New file here", onSelect: () => void newFile(node.path) }]
      : [
          { key: "open", label: "Open", onSelect: () => void openFile(node.path) },
          { key: "new", label: "New file in this folder", onSelect: () => void newFile(dirname(node.path)) },
        ]),
    { key: "rename", label: "Rename", hint: formatKey(mainKey("tree_rename")), onSelect: () => rename(node.path) },
    { key: "reveal", label: "Reveal in Finder", onSelect: () => void ipc.revealInFinder(node.path) },
    { key: "trash", label: "Move to Trash…", hint: formatKey(mainKey("tree_trash")), danger: true, onSelect: () => void trash(node) },
  ];

  const naming = creating && (creating.dir === root.path || rows.some((r) => r.node.path === creating.dir)) ? creating : null;
  const namingDepth = naming && naming.dir !== root.path ? (rows.find((r) => r.node.path === naming.dir)?.depth ?? 0) + 1 : 0;
  const newRow = naming && (
    <li role="none" className="mt-0.5" data-testid="tree-new">
      <div role="treeitem" aria-level={namingDepth + 1} aria-selected={false} style={{ paddingLeft: 8 + namingDepth * 14 }} className="flex min-h-7 items-center gap-1 rounded pr-8 text-[13px]">
        <span className="w-3 shrink-0" />
        <Icon name="file" size={14} className="shrink-0 text-muted" />
        <NameInput key={naming.seq} initial={naming.name} label={`Name of the new file (Return creates it, Escape cancels)`} onDone={(v, how) => void finishCreate(v, how)} />
      </div>
    </li>
  );

  if (!root.children?.length && !naming) {
    return (
      <div className="px-3 py-2 text-[12px] text-faint" data-testid="empty-folder">
        <p>This folder is empty.</p>
        <button type="button" className="mt-2 flex items-center gap-1.5 rounded-md border border-control px-2.5 py-1 text-[12.5px] text-fg hover:bg-hover" onClick={() => void newFile(root.path)}>
          <Icon name="newFile" size={14} />
          New file
        </button>
      </div>
    );
  }

  return (
    <>
      <ul ref={list} role="tree" aria-label="Files" className="px-1.5 pb-3">
        {naming?.dir === root.path && newRow}
        {rows.map(({ node, depth, pos, size }, at) => {
          const isOpen = expanded.has(node.path);
          const selected = !node.is_dir && node.path === activePath;
          const isStop = node.path === stop;
          const editing = renaming === node.path;
          return (
            <Fragment key={node.path}>
            <li role="none" className="group relative mt-0.5">
              <div
                role="treeitem"
                data-path={node.path}
                tabIndex={isStop ? 0 : -1}
                aria-level={depth + 1}
                aria-posinset={pos}
                aria-setsize={size}
                aria-expanded={node.is_dir ? isOpen : undefined}
                aria-selected={selected}
                onFocus={() => setCurrent(node.path)}
                onKeyDown={(e) => onKey(e, node, at)}
                onClick={() => {
                  setCurrent(node.path);
                  activate(node);
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setCurrent(node.path);
                  setMenu({ node, anchor: e.currentTarget, point: { x: e.clientX, y: e.clientY } });
                }}
                style={{ paddingLeft: 6 + depth * 12 }}
                className={`flex min-h-7 items-center gap-1 rounded pr-1.5 font-mono text-[12px] group-focus-within:pr-8 group-hover:pr-8 ${selected ? "bg-selected font-semibold shadow-[inset_3px_0_0_var(--accent)]" : "hover:bg-hover"} ${
                  !node.is_dir && !isMarkdownPath(node.name) && !node.name.endsWith(".toml") ? "text-faint" : ""
                }`}
                title={node.path}
              >
                {node.is_dir ? (
                  <Icon name="chevron" size={12} className={`shrink-0 text-faint transition-transform ${isOpen ? "rotate-90" : ""}`} />
                ) : (
                  <span className="w-3 shrink-0" />
                )}
                {editing ? (
                  <NameInput initial={node.name} label={`New name for ${node.name}`} onDone={(v, how) => void finishRename(node, v, how)} />
                ) : (
                  <span className="min-w-0 flex-1 truncate py-[3px]">{node.name}</span>
                )}
                {!node.is_dir && !editing && <FileMarks name={node.name} open={openIn(node.path)} info={modeOfRow(node.path)} path={node.path} />}
                {node.is_dir && !isOpen && !editing && <FolderMarks count={folderOpenCount(node.path, known, openIn)} />}
              </div>
              {!editing && (
                <IconButton
                  icon="more"
                  size={14}
                  title={`Actions for ${node.name}`}
                  data-testid="tree-more"
                  aria-haspopup="menu"
                  tabIndex={isStop ? 0 : -1}
                  onClick={(e) => setMenu({ node, anchor: e.currentTarget })}
                  className="absolute top-0 right-0.5 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 aria-expanded:opacity-100"
                  aria-expanded={menu?.node.path === node.path}
                />
              )}
            </li>
            {naming?.dir === node.path && newRow}
            </Fragment>
          );
        })}
      </ul>
      {/* Outside the tree, so that the menu's keys are not the tree's. */}
      {menu && <PopupMenu anchor={menu.anchor} point={menu.point} label={`Actions for ${menu.node.name}`} testId="tree-menu" items={items(menu.node)} onClose={() => setMenu(null)} />}
    </>
  );
}

/**
 * Right of a closed folder's name: how many items are open in the files below it. Agent modes are
 * per file; they show when the folder is opened, and in Files > To review without opening anything.
 */
function FolderMarks({ count }: { count: number }) {
  if (!count) return null;
  return (
    <span className="shrink-0 font-sans text-[12px] font-semibold text-muted tabular-nums" data-testid="folder-count" title={`${count} open item${count === 1 ? "" : "s"} in this folder`}>
      <span aria-hidden>{count}</span>
      <span className="sr-only">
        , {count} open item{count === 1 ? "" : "s"} inside
      </span>
    </span>
  );
}

/** Right of a file's name: how many items are open in it, and the agent mode that applies. */
function FileMarks({ name, path, open, info }: { name: string; path: string; open: FileOpen; info: ModeInfo | undefined }) {
  const count = openCount(open);
  const words = openWords(open);
  const mode = info?.mode;
  // Text documents always say their mode; other files only when a rule holds them to one.
  const tagged = mode && (isMarkdownPath(name) || mode !== "direct");
  const broken = info?.policy_error && info.policy_file === path;
  const label = mode ? (MODES.find((m) => m.id === mode)?.label ?? mode) : "";
  return (
    <span className="flex shrink-0 items-center gap-1 font-sans">
      {open.unapproved && (
        <span className="am-tag !text-danger" data-testid="unapproved-badge" title="Changed outside AMark: the file on disk is not the text you approved">
          <span aria-hidden>!</span>
          <span className="sr-only">changed outside AMark</span>
        </span>
      )}
      {count > 0 && (
        <span className="text-[12px] font-semibold tabular-nums" data-testid="open-count" title={words}>
          <span aria-hidden>{count}</span>
          <span className="sr-only">
            , {count} open: {words}
          </span>
        </span>
      )}
      {open.proposals > 0 && (
        <span className="sr-only" data-testid="proposal-badge">
          {open.proposals} proposal{open.proposals === 1 ? "" : "s"} waiting
        </span>
      )}
      {open.commits > 0 && (
        <span className="sr-only" data-testid="audit-badge">
          {newCommitsLabel(open.commits)}
        </span>
      )}
      {broken ? (
        <span className="am-tag !text-danger" data-testid="broken-tag" title={info!.policy_error!}>
          broken
        </span>
      ) : (
        tagged && (
          <span className="am-tag" data-testid="mode-tag" data-mode={mode} title={`Agent mode: ${label}`}>
            <span aria-hidden>{label.charAt(0)}</span>
            <span className="sr-only">, agent mode {label}</span>
          </span>
        )
      )}
    </span>
  );
}

/** How a name field was left. */
type NameEnd = "enter" | "escape" | "blur";

function NameInput({ initial, label, onDone }: { initial: string; label: string; onDone: (value: string, how: NameEnd) => void }) {
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    const dot = initial.lastIndexOf(".");
    el.setSelectionRange(0, dot > 0 ? dot : initial.length);
  }, [initial]);
  const finish = (v: string, how: NameEnd) => {
    if (done.current) return;
    done.current = true;
    onDone(v, how);
  };
  return (
    <input
      ref={ref}
      aria-label={label}
      title={label}
      defaultValue={initial}
      spellCheck={false}
      className="h-5 min-w-0 flex-1 rounded border border-accent bg-bg px-1 text-[12.5px] outline-none"
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Enter") {
          e.preventDefault();
          finish(e.currentTarget.value, "enter");
        }
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          finish(initial, "escape");
        }
      }}
      onBlur={(e) => finish(e.currentTarget.value, "blur")}
    />
  );
}
