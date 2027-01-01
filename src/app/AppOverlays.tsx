/**
 * 起動時には閉じているオーバーレイ（メニュー・ダイアログ・パレット・設定・検索・印刷）の遅延まとめ。
 *
 * データ消失リスクの通知（ProblemBanner / Toast / CloseDialog）はここへ置かず App.tsx に残す
 * （docs/knowledge/lazy-loading-entry-budget.md）。
 */

import { lazy, Suspense, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import type { EditorView } from "@codemirror/view";
import type { DocumentSummary } from "@/domain/document/types";
import type { RecentFile } from "@/domain/document/recents";
import type { WorkspaceEntry } from "@/domain/document/workspaces";
import type { EditorContextTarget } from "@/features/editor/EditorContextMenu";
import type { TableTarget } from "@/features/editor/table-edit";
import type { SearchHit } from "@/features/search/SearchAllPanel";
import type { FocusToggle } from "@/features/shell/focus-toggles";
import { settingsService, type ViewMode } from "@/services/settings-service";
import { workspaceService } from "@/services/workspace-service";
import type { ShowToast } from "@/ui/components/Banner";
import { preloadable } from "@/ui/preloadable";
import type { AppCommandActions } from "./AppCommandPalette";
import type { SidebarActionDeps } from "./sidebar-actions";

const loadSidebarActions = () => import("./sidebar-actions");
type SidebarActions = Awaited<ReturnType<typeof loadSidebarActions>>;
const loadSidebarContextMenus = () => {
  loadSidebarActions().catch(() => {});
  return import("@/features/sidebar/SidebarContextMenus");
};

const FileContextMenu = lazy(() =>
  loadSidebarContextMenus().then((m) => ({ default: m.FileContextMenu })),
);
const MultiFileContextMenu = lazy(() =>
  loadSidebarContextMenus().then((m) => ({ default: m.MultiFileContextMenu })),
);
const RecentContextMenu = lazy(() =>
  loadSidebarContextMenus().then((m) => ({ default: m.RecentContextMenu })),
);
const WorkspaceContextMenu = lazy(() =>
  loadSidebarContextMenus().then((m) => ({ default: m.WorkspaceContextMenu })),
);
const loadPrintSheet = () => import("@/features/preview/PrintSheet");
const PrintSheet = lazy(() => loadPrintSheet().then((m) => ({ default: m.PrintSheet })));
const TableDialog = preloadable(() =>
  import("@/features/editor/TableDialog").then((m) => m.TableDialog),
);
const SettingsModal = preloadable(() =>
  import("@/features/settings/SettingsModal").then((m) => m.SettingsModal),
);
const CommandPalette = preloadable(() =>
  import("./AppCommandPalette").then((m) => m.AppCommandPalette),
);
const SearchAllPanel = preloadable(() =>
  import("@/features/search/SearchAllPanel").then((m) => m.SearchAllPanel),
);
const MoreMenu = preloadable(() => import("@/features/shell/MoreMenu").then((m) => m.MoreMenu));
const EditorContextMenu = lazy(() =>
  import("@/features/editor/EditorContextMenu").then((m) => ({ default: m.EditorContextMenu })),
);

export function preloadAppOverlays(): Promise<unknown> {
  return Promise.all([
    CommandPalette.preload(),
    SearchAllPanel.preload(),
    SettingsModal.preload(),
    TableDialog.preload(),
    MoreMenu.preload(),
  ]);
}

export interface AppOverlaysProps {
  recentMenu: { file: RecentFile; position: { x: number; y: number } } | null;
  workspaceMenu: { entry: WorkspaceEntry; position: { x: number; y: number } } | null;
  contextMenu: { document: DocumentSummary; position: { x: number; y: number } } | null;
  multiMenu: { paths: string[]; position: { x: number; y: number } } | null;
  editorMenu: EditorContextTarget | null;
  table: TableTarget | null;
  moreMenu: { x: number; y: number } | null;
  searchAllOpen: boolean;
  settingsOpen: boolean;
  pdfExport: { path: string } | null;
  paletteOpen: boolean;
  sessionTitle: string | null;
  hasSession: boolean;
  hasConflictProblem: boolean;
  body: string;
  frontmatterRaw: string | null;
  baseDir: string;
  documents: DocumentSummary[];
  hasWorkspace: boolean;
  archived: string[];
  pinned: string[];
  searchIncludeArchived: boolean;
  editorView: MutableRefObject<EditorView | null>;
  frontmatterPrefix: MutableRefObject<string>;
  showToast: ShowToast;
  runSidebarAction: (fn: (m: SidebarActions, deps: SidebarActionDeps) => Promise<void>) => void;
  newNote: () => void;
  openWorkspace: () => void;
  openFile: () => void;
  toggleSidebar: () => void;
  toggleFocusSetting: (key: FocusToggle) => void;
  setView: (mode: ViewMode) => void;
  openFind: (query?: string) => void;
  openHistory: () => void;
  openConflictDiff: () => void;
  openDocument: (doc: DocumentSummary) => Promise<boolean>;
  onOpenHit: (hit: SearchHit) => void;
  setPdfExport: Dispatch<SetStateAction<{ path: string } | null>>;
  onPdfDone: (path: string, error: unknown) => void;
  setRecentMenu: Dispatch<
    SetStateAction<{ file: RecentFile; position: { x: number; y: number } } | null>
  >;
  setWorkspaceMenu: Dispatch<
    SetStateAction<{ entry: WorkspaceEntry; position: { x: number; y: number } } | null>
  >;
  setContextMenu: Dispatch<
    SetStateAction<{ document: DocumentSummary; position: { x: number; y: number } } | null>
  >;
  setMultiMenu: Dispatch<
    SetStateAction<{ paths: string[]; position: { x: number; y: number } } | null>
  >;
  setEditorMenu: Dispatch<SetStateAction<EditorContextTarget | null>>;
  setTable: Dispatch<SetStateAction<TableTarget | null>>;
  setMoreMenu: Dispatch<SetStateAction<{ x: number; y: number } | null>>;
  setSearchAllOpen: Dispatch<SetStateAction<boolean>>;
  setSettingsOpen: Dispatch<SetStateAction<boolean>>;
  closeSettings: () => void;
  setTocOpen: Dispatch<SetStateAction<boolean>>;
  setPaletteOpen: Dispatch<SetStateAction<boolean>>;
}

export function AppOverlays(p: AppOverlaysProps) {
  const { showToast } = p;
  const openSettings = () => p.setSettingsOpen(true);
  const openSearchAll = () => p.setSearchAllOpen(true);
  const commandActions: AppCommandActions = {
    newNote: p.newNote,
    openWorkspace: p.openWorkspace,
    openFile: p.openFile,
    toggleSidebar: p.toggleSidebar,
    toggleFocusSetting: p.toggleFocusSetting,
    setView: p.setView,
    openSettings,
    openFind: () => p.openFind(),
    openSearchAll,
    openToc: () => p.setTocOpen(true),
    startPdfExport: (path) => p.setPdfExport((job) => job ?? { path }),
    showToast,
    openHistory: p.openHistory,
    editorView: () => p.editorView.current,
    openConflictDiff: p.hasConflictProblem ? p.openConflictDiff : undefined,
  };

  return (
    <>
      {p.recentMenu ? (
        <Suspense fallback={null}>
          <RecentContextMenu
            file={p.recentMenu.file}
            position={p.recentMenu.position}
            onClose={() => p.setRecentMenu(null)}
            onAction={(action, file) =>
              p.runSidebarAction((m, deps) => m.runRecentAction(deps, action, file))
            }
          />
        </Suspense>
      ) : null}

      {p.workspaceMenu ? (
        <Suspense fallback={null}>
          <WorkspaceContextMenu
            entry={p.workspaceMenu.entry}
            position={p.workspaceMenu.position}
            onClose={() => p.setWorkspaceMenu(null)}
            onAction={(action, entry) =>
              p.runSidebarAction((m, deps) => m.runWorkspaceAction(deps, action, entry))
            }
          />
        </Suspense>
      ) : null}

      {p.contextMenu ? (
        <Suspense fallback={null}>
          <FileContextMenu
            document={p.contextMenu.document}
            position={p.contextMenu.position}
            archived={workspaceService.isArchived(p.contextMenu.document.relativePath)}
            pinned={workspaceService.isPinned(p.contextMenu.document.relativePath)}
            onClose={() => p.setContextMenu(null)}
            onAction={(action, doc) =>
              p.runSidebarAction((m, deps) => m.runFileAction(deps, action, doc))
            }
          />
        </Suspense>
      ) : null}

      {p.editorMenu ? (
        <Suspense fallback={null}>
          <EditorContextMenu
            onTable={p.setTable}
            target={p.editorMenu}
            view={p.editorView.current}
            onSearch={p.openFind}
            onError={(message) => showToast({ urgency: "action_required", message })}
            onClose={() => p.setEditorMenu(null)}
          />
        </Suspense>
      ) : null}

      {p.table ? (
        <Suspense fallback={null}>
          <TableDialog target={p.table} onClose={() => p.setTable(null)} />
        </Suspense>
      ) : null}

      {p.multiMenu ? (
        <Suspense fallback={null}>
          <MultiFileContextMenu
            paths={p.multiMenu.paths}
            position={p.multiMenu.position}
            archived={p.archived}
            pinned={p.pinned}
            onClose={() => p.setMultiMenu(null)}
            onAction={(action, paths) =>
              p.runSidebarAction((m, deps) => m.runMultiAction(deps, action, paths))
            }
          />
        </Suspense>
      ) : null}

      {p.moreMenu ? (
        <Suspense fallback={null}>
          <MoreMenu
            position={p.moreMenu}
            canAddMetadata={p.hasSession && p.frontmatterRaw == null}
            editorView={p.editorView}
            frontmatterPrefix={p.frontmatterPrefix}
            onFind={() => p.openFind()}
            onSearchAll={openSearchAll}
            onOpenWorkspace={p.openWorkspace}
            onOpenSettings={openSettings}
            onClose={() => p.setMoreMenu(null)}
          />
        </Suspense>
      ) : null}

      {p.searchAllOpen ? (
        <Suspense fallback={null}>
          <SearchAllPanel
            hasWorkspace={p.hasWorkspace}
            includeArchived={p.searchIncludeArchived}
            onIncludeArchivedChange={(value) =>
              settingsService.update({ searchIncludeArchived: value })
            }
            onOpenHit={p.onOpenHit}
            onClose={() => p.setSearchAllOpen(false)}
          />
        </Suspense>
      ) : null}

      {p.settingsOpen ? (
        <Suspense fallback={null}>
          <SettingsModal onClose={p.closeSettings} />
        </Suspense>
      ) : null}

      {p.pdfExport && p.sessionTitle != null ? (
        <Suspense fallback={null}>
          <PrintSheet
            path={p.pdfExport.path}
            title={p.sessionTitle}
            body={p.body}
            frontmatterRaw={p.frontmatterRaw}
            baseDir={p.baseDir}
            onDone={p.onPdfDone}
          />
        </Suspense>
      ) : null}

      {p.paletteOpen ? (
        <Suspense fallback={null}>
          <CommandPalette
            actions={commandActions}
            documents={p.documents}
            onOpenDocument={(doc) => void p.openDocument(doc)}
            onClose={() => p.setPaletteOpen(false)}
          />
        </Suspense>
      ) : null}
    </>
  );
}
