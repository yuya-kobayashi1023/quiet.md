/**
 * Sidebar。
 *
 * .specs/ui/ui-spec.md §2 / §3、ADR-006、U-024。
 *
 * 禁止（§2）: `FILES` 見出し / Logo placeholder / footer の件数表示 /
 * Settings 上の強い divider / `Saved` 文字列。
 */

import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import type { DocumentSummary, SaveState } from "@/domain/document/types";
import type { RecentFile } from "@/domain/document/recents";
import type { SidebarSelection } from "@/domain/document/selection";
import type { WorkspaceEntry } from "@/domain/document/workspaces";
import {
  ArchiveIcon,
  PlusIcon,
  SettingsIcon,
  SidebarIcon,
  WorkspaceIcon,
} from "@/ui/components/icons";
import { Tooltip, TooltipButton } from "@/ui/components/Tooltip";
import { preloadable, preloadWhenIdle } from "@/ui/preloadable";
import "./sidebar.css";

const SidebarExpanded = preloadable(() =>
  import("./SidebarExpanded").then((m) => m.SidebarExpanded),
);
const WorkspacePicker = preloadable(() =>
  import("./WorkspacePicker").then((m) => m.WorkspacePicker),
);

interface SidebarProps {
  documents: DocumentSummary[];
  recents: RecentFile[];
  workspaces: WorkspaceEntry[];
  workspaceRoot: string | null;
  workspaceName: string | null;
  archived: string[];
  pinned: string[];
  expandedFolders: string[];
  activePath: string | null;
  selection: SidebarSelection;
  saveState: SaveState;
  collapsed: boolean;
  compact: boolean;
  showCreatedAt: boolean;
  flash?: readonly string[];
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
  onSelectWorkspace: (entry: WorkspaceEntry) => void;
  onOpenWorkspace: () => void;
  onWorkspaceContextMenu: (entry: WorkspaceEntry, position: { x: number; y: number }) => void;
}

export function Sidebar(props: SidebarProps) {
  const {
    workspaces,
    workspaceRoot,
    saveState,
    collapsed,
    compact,
    onToggleCollapsed,
    onNewNote,
    onOpenSettings,
    onSelectWorkspace,
    onOpenWorkspace,
    onWorkspaceContextMenu,
  } = props;

  const hasDirty = saveState !== "clean";
  const [pickerOpen, setPickerOpen] = useState(false);
  // Archive は畳んだ状態から始める（ADR-023）。開閉は metadata に保存しない。
  const [archiveOpen, setArchiveOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const closePicker = useCallback(() => setPickerOpen(false), []);
  const togglePicker = useCallback(() => setPickerOpen((open) => !open), []);
  const toggleArchive = useCallback(() => setArchiveOpen((open) => !open), []);
  const openArchive = useCallback(() => setArchiveOpen(true), []);

  // 展開・切り替えは押してすぐ出したい。起動して手が空いたら読んでおく。
  useEffect(() => preloadWhenIdle([SidebarExpanded.preload, WorkspacePicker.preload]), []);

  // Workspace が変わったら閉じる。Context menu の「開く」から切り替えたときもここで閉じる。
  useEffect(() => setPickerOpen(false), [workspaceRoot]);

  const picker = pickerOpen ? (
    <Suspense fallback={null}>
      <WorkspacePicker
        workspaces={workspaces}
        workspaceRoot={workspaceRoot}
        anchor={anchorRef.current}
        collapsed={collapsed}
        onSelect={(entry) => {
          closePicker();
          onSelectWorkspace(entry);
        }}
        onOpenWorkspace={() => {
          closePicker();
          onOpenWorkspace();
        }}
        onContextMenu={onWorkspaceContextMenu}
        onClose={closePicker}
      />
    </Suspense>
  ) : null;

  if (collapsed) {
    return (
      <aside className="sidebar sidebar--collapsed" data-compact={compact}>
        {/* Top bar と同じ高さの帯。ここも title bar として掴める（ADR-010）。 */}
        <div className="sidebar-top" data-tauri-drag-region="deep">
          <TooltipButton
            className="icon-btn"
            label="サイドバーを開く"
            shortcut="Ctrl+B"
            onClick={onToggleCollapsed}
          >
            <svg viewBox="82 82 348 348" aria-hidden="true" className="rail-brand">
              <path d="M216 138 184 374 M330 138 298 374 M138 292H364" />
              <path d="M148 222H374" />
            </svg>
          </TooltipButton>
        </div>
        <nav className="rail" aria-label="サイドバー">
          {/* Workspace の切り替えは畳んだままでもできる（ADR-016）。 */}
          <TooltipButton
            ref={anchorRef}
            className="rail-btn"
            label="Workspace を切り替える"
            aria-haspopup="menu"
            aria-expanded={pickerOpen}
            onClick={togglePicker}
          >
            <WorkspaceIcon />
          </TooltipButton>
          <div className="rail-divider" aria-hidden="true" />
          <TooltipButton className="rail-btn" label="ノート" onClick={onToggleCollapsed}>
            <SidebarIcon />
            {hasDirty ? <span className="rail-dot" aria-hidden="true" /> : null}
          </TooltipButton>
          <TooltipButton className="rail-btn" label="新規ノート" shortcut="Ctrl+N" onClick={onNewNote}>
            <PlusIcon />
          </TooltipButton>
          {/* 押した先で Archive が見えるよう、区分も開いてから Sidebar を開く（ADR-023 §6）。 */}
          <TooltipButton
            className="rail-btn"
            label="アーカイブ"
            onClick={() => {
              setArchiveOpen(true);
              onToggleCollapsed();
            }}
          >
            <ArchiveIcon />
          </TooltipButton>
        </nav>
        {picker}
        <div className="sidebar-bottom">
          <TooltipButton
            className="rail-btn"
            label="設定"
            shortcut="Ctrl+,"
            onClick={onOpenSettings}
          >
            <SettingsIcon />
          </TooltipButton>
        </div>
      </aside>
    );
  }

  return (
    <Suspense fallback={<aside className="sidebar" data-compact={compact} />}>
      <SidebarExpanded
        {...props}
        pickerOpen={pickerOpen}
        archiveOpen={archiveOpen}
        anchorRef={anchorRef}
        picker={picker}
        onTogglePicker={togglePicker}
        onToggleArchive={toggleArchive}
        onOpenArchive={openArchive}
      />
    </Suspense>
  );
}

export { SidebarExpanded, Tooltip };
