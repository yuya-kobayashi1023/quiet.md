import { Suspense, useEffect, useState, type ReactNode, type RefObject } from "react";
import type { DocumentSummary, SaveState } from "@/domain/document/types";
import type { RecentFile } from "@/domain/document/recents";
import {
  EMPTY_SELECTION,
  nextSelection,
  type SelectionClick,
  type SidebarSelection,
} from "@/domain/document/selection";
import { formatCreatedAt } from "@/domain/document/timestamps";
import { buildTree, type TreeRow } from "@/services/workspace-service/tree";
import {
  ChevronDownIcon,
  FolderIcon,
  PlusIcon,
  SettingsIcon,
  SidebarIcon,
  WorkspaceIcon,
} from "@/ui/components/icons";
import { ChevronIcon, FileIcon, PinIcon } from "@/ui/components/deferred-icons";
import { TooltipButton } from "@/ui/components/Tooltip";
import { useTruncationTooltip } from "@/ui/components/truncation-tooltip";
import { preloadable, preloadWhenIdle } from "@/ui/preloadable";
import { SaveDot } from "./SaveDot";

const RecentList = preloadable(() => import("./RecentList").then((m) => m.RecentList));

export interface SidebarExpandedProps {
  documents: DocumentSummary[];
  recents: RecentFile[];
  workspaceRoot: string | null;
  workspaceName: string | null;
  archived: string[];
  pinned: string[];
  expandedFolders: string[];
  activePath: string | null;
  selection: SidebarSelection;
  saveState: SaveState;
  compact: boolean;
  showCreatedAt: boolean;
  flash?: readonly string[];
  pickerOpen: boolean;
  archiveOpen: boolean;
  anchorRef: RefObject<HTMLButtonElement | null>;
  picker: ReactNode;
  onTogglePicker: () => void;
  onToggleArchive: () => void;
  onOpenArchive: () => void;
  onToggleCollapsed: () => void;
  onSelect: (doc: DocumentSummary) => void;
  onSelectionChange: (selection: SidebarSelection) => void;
  onNewNote: () => void;
  onToggleFolder: (path: string) => void;
  onOpenSettings: () => void;
  onContextMenu: (
    doc: DocumentSummary,
    position: { x: number; y: number },
    selectedPaths?: string[],
  ) => void;
  onSelectRecent: (file: RecentFile) => void;
  onRecentContextMenu: (file: RecentFile, position: { x: number; y: number }) => void;
}

/** 修飾キーからクリックの意味を決める（ADR-024 §2）。macOS の Meta は Ctrl と同じ扱い。 */
function clickKind(e: { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }): SelectionClick {
  if (e.shiftKey) return "range";
  if (e.ctrlKey || e.metaKey) return "toggle";
  return "plain";
}

function FileRow({
  row,
  active,
  selected,
  flash,
  saveState,
  showCreatedAt,
  onFileClick,
  onContextMenu,
}: {
  row: Extract<TreeRow, { kind: "file" }>;
  active: boolean;
  selected: boolean;
  flash?: boolean;
  saveState: SaveState;
  showCreatedAt: boolean;
  onFileClick: (doc: DocumentSummary, click: SelectionClick) => void;
  onContextMenu: (doc: DocumentSummary, position: { x: number; y: number }) => void;
}) {
  const { ref, tooltip, handlers } = useTruncationTooltip(row.document.filename);

  return (
    <>
      <button
        type="button"
        className={`tree-row tree-row--file${active ? " is-active" : ""}${
          selected ? " is-selected" : ""
        }${flash ? " is-quiet-flash" : ""}`}
        style={{ paddingLeft: `${8 + row.depth * 13}px` }}
        aria-current={active ? "true" : undefined}
        onMouseDown={(e) => {
          if (e.shiftKey) e.preventDefault();
        }}
        onClick={(e) => onFileClick(row.document, clickKind(e))}
        onContextMenu={(e) => {
          e.preventDefault();
          onContextMenu(row.document, { x: e.clientX, y: e.clientY });
        }}
        {...handlers}
      >
        {row.pinned ? <PinIcon className="tree-icon tree-pin" /> : <FileIcon className="tree-icon" />}
        <span className="tree-label" ref={ref}>
          {row.document.filename}
        </span>
        {showCreatedAt ? (
          <span className="tree-time">{formatCreatedAt(row.document.createdAt)}</span>
        ) : null}
        {active ? <SaveDot state={saveState} /> : null}
      </button>
      {tooltip}
    </>
  );
}

/** 下端に固定した区分は、行が増えても Sidebar を押し上げないよう一覧だけをスクロールさせる。 */
function SectionRows({ docked, children }: { docked: boolean; children: ReactNode }) {
  return docked ? <div className="dock-list">{children}</div> : <>{children}</>;
}

function Section({
  label,
  rows,
  activePath,
  selectedPaths,
  flash,
  saveState,
  showCreatedAt,
  onFileClick,
  onToggleFolder,
  onContextMenu,
  action,
  disclosure,
}: {
  label: string;
  rows: TreeRow[];
  activePath: string | null;
  selectedPaths: ReadonlySet<string>;
  flash?: readonly string[];
  saveState: SaveState;
  showCreatedAt: boolean;
  onFileClick: (doc: DocumentSummary, click: SelectionClick) => void;
  onToggleFolder: (path: string) => void;
  onContextMenu: (doc: DocumentSummary, position: { x: number; y: number }) => void;
  action?: { label: string; shortcut?: string; onClick: () => void };
  disclosure?: { open: boolean; onToggle: () => void };
}) {
  if (rows.length === 0 && !action) return null;

  const visibleRows = disclosure && !disclosure.open ? [] : rows;

  return (
    <section className={disclosure ? "sidebar-dock" : "tree-section"}>
      {disclosure ? (
        <button
          type="button"
          className="section-head section-head--toggle"
          aria-expanded={disclosure.open}
          onClick={disclosure.onToggle}
        >
          <span className="section-label">{label}</span>
          <ChevronDownIcon className="recent-caret" />
        </button>
      ) : (
        <div className="section-head">
          <h2 className="section-label">{label}</h2>
          {action ? (
            <TooltipButton
              className="section-action"
              label={action.label}
              shortcut={action.shortcut}
              onClick={action.onClick}
            >
              <PlusIcon />
            </TooltipButton>
          ) : null}
        </div>
      )}

      <SectionRows docked={disclosure !== undefined}>
        {visibleRows.map((row) =>
          row.kind === "folder" ? (
            <button
              key={`folder:${row.path}`}
              type="button"
              className="tree-row tree-row--folder"
              style={{ paddingLeft: `${8 + row.depth * 13}px` }}
              aria-expanded={row.expanded}
              onClick={() => onToggleFolder(row.path)}
            >
              <ChevronIcon
                className={`tree-chevron${row.expanded ? " is-expanded" : ""}`}
              />
              <FolderIcon className="tree-icon" />
              <span className="tree-label">{row.name}</span>
            </button>
          ) : (
            <FileRow
              key={row.document.path}
              row={row}
              active={row.document.path === activePath}
              selected={selectedPaths.has(row.document.relativePath)}
              flash={
                flash?.includes(row.document.path) ||
                flash?.includes(row.document.relativePath)
              }
              saveState={saveState}
              showCreatedAt={showCreatedAt}
              onFileClick={onFileClick}
              onContextMenu={onContextMenu}
            />
          ),
        )}
      </SectionRows>
    </section>
  );
}

export function SidebarExpanded(props: SidebarExpandedProps) {
  const {
    documents,
    recents,
    workspaceRoot,
    workspaceName,
    archived,
    pinned,
    expandedFolders,
    activePath,
    selection,
    saveState,
    compact,
    showCreatedAt,
    flash,
    pickerOpen,
    archiveOpen,
    anchorRef,
    picker,
    onTogglePicker,
    onToggleArchive,
    onOpenArchive,
    onToggleCollapsed,
    onSelect,
    onSelectionChange,
    onNewNote,
    onToggleFolder,
    onOpenSettings,
    onContextMenu,
    onSelectRecent,
    onRecentContextMenu,
  } = props;

  const notes = buildTree(documents, archived, expandedFolders, "notes", pinned);
  const archiveRows = buildTree(documents, archived, expandedFolders, "archive", pinned);
  const [recentOpen, setRecentOpen] = useState(false);
  const [recentExpanded, setRecentExpanded] = useState(false);

  useEffect(() => preloadWhenIdle([RecentList.preload]), []);

  const activeInArchive = archiveRows.some(
    (row) => row.kind === "file" && row.document.path === activePath,
  );

  useEffect(() => {
    if (activeInArchive) onOpenArchive();
  }, [activePath, activeInArchive, onOpenArchive]);

  const fileOrder = [...notes, ...(archiveOpen ? archiveRows : [])].flatMap((row) =>
    row.kind === "file" ? [row.document.relativePath] : [],
  );
  const visible = new Set(fileOrder);
  const selected = selection.paths.filter((path) => visible.has(path));
  const selectedSet = new Set(selected);

  const onFileClick = (doc: DocumentSummary, click: SelectionClick) => {
    if (click !== "plain") {
      onSelectionChange(nextSelection(selection, fileOrder, doc.relativePath, click));
      return;
    }
    if (selection.paths.length > 0) onSelectionChange(EMPTY_SELECTION);
    onSelect(doc);
  };

  const onFileContextMenu = (doc: DocumentSummary, position: { x: number; y: number }) => {
    const inside = selectedSet.has(doc.relativePath);
    if (!inside && selection.paths.length > 0) onSelectionChange(EMPTY_SELECTION);
    onContextMenu(doc, position, inside && selected.length > 1 ? selected : undefined);
  };

  return (
    <aside className="sidebar" data-compact={compact}>
      <div className="sidebar-top" data-tauri-drag-region="deep">
        <TooltipButton
          className="icon-btn"
          label="サイドバーを閉じる"
          shortcut="Ctrl+B"
          onClick={onToggleCollapsed}
        >
          <SidebarIcon />
        </TooltipButton>
      </div>

      <nav className="tree" aria-label="ファイル">
        <section className="tree-section">
          <div className="section-head">
            <h2 className="section-label">ワークスペース</h2>
            <TooltipButton
              className="section-action"
              label="Workspace を切り替える"
              aria-haspopup="menu"
              aria-expanded={pickerOpen}
              onClick={onTogglePicker}
            >
              <ChevronDownIcon className={`ws-caret${pickerOpen ? " is-open" : ""}`} />
            </TooltipButton>
          </div>
          <button
            type="button"
            ref={anchorRef}
            className={`tree-row tree-row--file${workspaceName ? " is-active" : ""}`}
            style={{ paddingLeft: "8px" }}
            title={workspaceRoot ?? undefined}
            aria-haspopup="menu"
            aria-expanded={pickerOpen}
            onClick={onTogglePicker}
          >
            <WorkspaceIcon className="tree-icon" />
            <span className="tree-label">{workspaceName ?? "Workspace を選択"}</span>
          </button>
        </section>

        <Section
          label="ノート"
          rows={notes}
          activePath={activePath}
          selectedPaths={selectedSet}
          flash={flash}
          saveState={saveState}
          showCreatedAt={showCreatedAt}
          onFileClick={onFileClick}
          onToggleFolder={onToggleFolder}
          onContextMenu={onFileContextMenu}
          action={{ label: "新規ノート", shortcut: "Ctrl+N", onClick: onNewNote }}
        />
      </nav>

      {picker}

      <Section
        label="アーカイブ"
        rows={archiveRows}
        activePath={activePath}
        selectedPaths={selectedSet}
        flash={flash}
        saveState={saveState}
        showCreatedAt={showCreatedAt}
        onFileClick={onFileClick}
        onToggleFolder={onToggleFolder}
        onContextMenu={onFileContextMenu}
        disclosure={{ open: archiveOpen, onToggle: onToggleArchive }}
      />

      {recents.length > 0 ? (
        <section className="sidebar-recent" aria-label="Recent">
          <button
            type="button"
            className="section-head section-head--toggle"
            aria-expanded={recentOpen}
            aria-controls="recent-list"
            onClick={() => setRecentOpen((open) => !open)}
          >
            <span className="section-label">最近のファイル</span>
            <ChevronDownIcon className="recent-caret" />
          </button>
          {recentOpen ? (
            <Suspense fallback={null}>
              <RecentList
                recents={recents}
                expanded={recentExpanded}
                activePath={activePath}
                flash={flash}
                saveState={saveState}
                onToggleExpanded={() => setRecentExpanded((expanded) => !expanded)}
                onSelect={onSelectRecent}
                onContextMenu={onRecentContextMenu}
              />
            </Suspense>
          ) : null}
        </section>
      ) : null}

      <div className="sidebar-bottom">
        <button type="button" className="utility-row" onClick={onOpenSettings}>
          <SettingsIcon className="tree-icon" />
          <span>設定</span>
        </button>
      </div>
    </aside>
  );
}
