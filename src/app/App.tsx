/**
 * App shell。
 *
 * 状態の持ち主は service 側。ここは組み立てとキーボード操作だけを担う。
 */

import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { EditorView } from "@codemirror/view";
import { EditorSelection } from "@codemirror/state";
import { Sidebar } from "@/features/sidebar/Sidebar";
import { StatusBar, TopBar } from "@/features/shell/TopBar";
import { useSyncScroll } from "@/features/shell/use-sync-scroll";
import { saveCopy, useDocumentClose } from "@/features/shell/use-document-close";
import { Editor } from "@/features/editor/Editor";
import type { EditorContextTarget } from "@/features/editor/EditorContextMenu";
import {
  applyReloadCarry,
  captureReloadCarry,
  type ReloadCarry,
} from "@/features/editor/reload-carry";
import type { Command } from "@/features/command-palette/CommandPalette";
import type { SearchHit } from "@/features/search/SearchAllPanel";
import type { TableTarget } from "@/features/editor/table-edit";
import { HEADING_MARGIN } from "@/features/toc/use-active-heading";
import {
  ProblemBanner,
  Toast,
  type ShowToast,
  type ToastState,
} from "@/ui/components/Banner";
import { whenNotComposing } from "@/ui/ime";
import {
  addFrontmatter,
  detectFrontmatter,
  replaceFrontmatter,
} from "@/domain/document/frontmatter-slice";
import {
  countCharacters,
  countWords,
  derivedStatsDelayMs,
} from "@/domain/document/edit-performance";
import { relativeNoteTarget } from "@/domain/document/note-path";
import { pastedImageFilename } from "@/domain/document/pasted-image";
import { toggleTaskLine } from "@/domain/document/task-list";
import {
  filenameWithExtension,
  HEADING_ID_PREFIX,
  type DocumentSummary,
} from "@/domain/document/types";
import {
  filenameOf,
  isInsideWorkspace,
  RECENT_LIMIT,
  visibleRecents,
  type RecentFile,
} from "@/domain/document/recents";
import { workspaceForPath, type WorkspaceEntry } from "@/domain/document/workspaces";
import { EMPTY_SELECTION, type SidebarSelection } from "@/domain/document/selection";
import { documentService } from "@/services/document-service";
import { settingsService, type ViewMode } from "@/services/settings-service";
import { workspaceService } from "@/services/workspace-service";
import * as native from "@/services/native-bridge";
import { NativeError } from "@/domain/document/errors";
import { resolveShortcut } from "@/features/shell/shortcuts";
import {
  FOCUS_TOGGLES,
  sidebarToggle,
  type FocusToggle,
} from "@/features/shell/focus-toggles";
import "@/ui/global.css";
import type { CompareViewProps } from "@/features/compare/CompareView";
import "@/ui/components/context-menu.css";

const loadPreview = () => import("@/features/preview/Preview");
const loadTocPopover = () => import("@/features/toc/TocPopover");
const loadSidebarContextMenus = () => import("@/features/sidebar/SidebarContextMenus");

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

const Preview = lazy(() => loadPreview().then((m) => ({ default: m.Preview })));
const PrintSheet = lazy(() =>
  import("@/features/preview/PrintSheet").then((m) => ({ default: m.PrintSheet })),
);
const Metadata = lazy(() =>
  import("@/features/frontmatter/Metadata").then((m) => ({ default: m.Metadata })),
);
const TocOutline = lazy(() => loadTocPopover().then((m) => ({ default: m.TocOutline })));
const TableDialog = lazy(() =>
  import("@/features/editor/TableDialog").then((m) => ({ default: m.TableDialog })),
);
const SettingsModal = lazy(() =>
  import("@/features/settings/SettingsModal").then((m) => ({ default: m.SettingsModal })),
);
const CommandPalette = lazy(() =>
  import("@/features/command-palette/CommandPalette").then((m) => ({ default: m.CommandPalette })),
);
// 比べる画面（ADR-038 / ADR-037）。画面ごと遅延読み込みし、Entry に置くのはこの呼び出しだけ。
const CompareView = lazy(() => import("@/features/compare/CompareView"));
const FindBar = lazy(() =>
  import("@/features/search/FindBar").then((m) => ({ default: m.FindBar })),
);
const SearchAllPanel = lazy(() =>
  import("@/features/search/SearchAllPanel").then((m) => ({ default: m.SearchAllPanel })),
);
const EditorContextMenu = lazy(() =>
  import("@/features/editor/EditorContextMenu").then((m) => ({ default: m.EditorContextMenu })),
);

function useStore<T>(store: { get: () => T; subscribe: (fn: () => void) => () => void }): T {
  return useSyncExternalStore(store.subscribe, store.get, store.get);
}

/**
 * New Window の URL から開く対象を取り出す（ADR-013）。
 *
 * Native は新しい Window を `index.html?path=` / `?workspace=` で開く。
 */
function targetFromLocation(): native.OpenTarget | null {
  if (typeof window === "undefined") return null;
  const params = new URLSearchParams(window.location.search);
  const file = params.get("path");
  if (file) return { kind: "file", path: file };
  const workspace = params.get("workspace");
  if (workspace) return { kind: "workspace", path: workspace };
  return null;
}

/** パスの親フォルダ。区切りは Native が返した形をそのまま使う。 */
function parentOf(path: string): string {
  const separator = path.includes("\\") ? "\\" : "/";
  const at = path.lastIndexOf(separator);
  return at <= 0 ? path : path.slice(0, at);
}

/**
 * File を base64 にする。`btoa` に大きな文字列を組んで渡すと数 MB で stack を食うので、
 * FileReader の data URL から本文だけを切り出す。
 */
function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = typeof reader.result === "string" ? reader.result : "";
      resolve(url.slice(url.indexOf(",") + 1));
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

/** `target` の上端が pane の上端から `margin` px 下に来る scrollTop。 */
function scrollTopFor(pane: HTMLElement, target: HTMLElement, margin: number): number {
  return (
    pane.scrollTop + target.getBoundingClientRect().top - pane.getBoundingClientRect().top - margin
  );
}

/** Preview で、本文の `line` 行目以前に始まる最後の要素（ADR-012 の data-source-line）。 */
function previewElementAtLine(pane: HTMLElement, line: number): HTMLElement | null {
  let found: { line: number; el: HTMLElement } | null = null;
  for (const el of pane.querySelectorAll<HTMLElement>("[data-source-line]")) {
    const rawLine = Number(el.dataset.sourceLine);
    if (!Number.isFinite(rawLine)) continue;
    const section = el.parentElement?.hasAttribute("data-section-line-offset")
      ? el.parentElement
      : el.closest<HTMLElement>("[data-section-line-offset]");
    const offset = Number(section?.dataset.sectionLineOffset ?? 0);
    const at = rawLine + (Number.isFinite(offset) ? offset : 0);
    if (at > line) continue;
    if (!found || at >= found.line) found = { line: at, el };
  }
  return found?.el ?? null;
}

export function App() {
  const settings = useStore(settingsService.store);
  const workspace = useStore(workspaceService.store);
  const docState = useStore(documentService.store);
  const session = docState.session;

  const [tocOpen, setTocOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const closeSettings = useCallback(() => setSettingsOpen(false), []);
  const [paletteOpen, setPaletteOpen] = useState(false);
  /** Find bar。開いているあいだの初期検索語も持つ（ADR-025 §2）。 */
  const [find, setFind] = useState<{ query: string } | null>(null);
  // 比べる画面。入口（競合の banner・Palette）は PR5 / PR6。開発時だけ E2E から直接開ける。
  const [compare, setCompare] = useState<Omit<CompareViewProps, "onClose"> | null>(null);
  if (import.meta.env.DEV) (window as { __quietCompare?: unknown }).__quietCompare = setCompare;
  const [searchAllOpen, setSearchAllOpen] = useState(false);
  /** Search All から飛んできた行き先。文書を開いた後に消費する。 */
  const [pendingHit, setPendingHit] = useState<SearchHit | null>(null);
  /** PDF 書き出し中の保存先。紙面（PrintSheet）はこれが入っている間だけ mount する（ADR-021）。 */
  const [pdfExport, setPdfExport] = useState<{ path: string } | null>(null);
  const [moreMenu, setMoreMenu] = useState<{ x: number; y: number } | null>(null);
  const [toast, setToast] = useState<ToastState | null>(null);
  const [recoveryWarning, setRecoveryWarning] = useState<string | null>(null);
  const [externalChangeError, setExternalChangeError] = useState<{
    path: string;
    message: string;
  } | null>(null);
  const [cursor, setCursor] = useState({ line: 1, column: 1 });
  // 文書を離れる瞬間に読むための写し。state は render 待ちで遅れる。
  const cursorRef = useRef(cursor);
  const [titleDraft, setTitleDraft] = useState<string | null>(null);
  const [titleError, setTitleError] = useState<string | null>(null);
  /**
   * タイトルを Enter で確定したあと、本文へカーソルを移すための合図。
   *
   * Rename が成功すると `session.path` が変わり Editor が作り直されるので、
   * blur の直後に focus しても新しい view には効かない。
   * token と path の両方を依存に入れて、view が入れ替わった後にもう一度 focus する。
   */
  const [bodyFocusToken, setBodyFocusToken] = useState(0);
  // 新規ノートと Rename はクリックではなく外側からタイトル欄に入るので、focus も外側から要求する。
  const [titleFocusToken, setTitleFocusToken] = useState(0);
  /** Sidebar のまとめて選択（ADR-024）。相対パスで持つので、行が消えても破綻しない。 */
  const [selection, setSelection] = useState<SidebarSelection>(EMPTY_SELECTION);
  const [contextMenu, setContextMenu] = useState<{
    document: DocumentSummary;
    position: { x: number; y: number };
  } | null>(null);
  const [multiMenu, setMultiMenu] = useState<{
    paths: string[];
    position: { x: number; y: number };
  } | null>(null);
  const [recentMenu, setRecentMenu] = useState<{
    file: RecentFile;
    position: { x: number; y: number };
  } | null>(null);
  const [workspaceMenu, setWorkspaceMenu] = useState<{
    entry: WorkspaceEntry;
    position: { x: number; y: number };
  } | null>(null);
  const [editorMenu, setEditorMenu] = useState<EditorContextTarget | null>(null);
  const [table, setTable] = useState<TableTarget | null>(null);

  const editorView = useRef<EditorView | null>(null);
  // いまの Editor がどの文書のどの読込から作られたか。外部変更の読み直しで
  // カーソル・選択・scroll を新しい Editor へ引き継ぐのに使う（ADR-033）。
  const editorOrigin = useRef<{ path: string; loadId: number } | null>(null);
  const reloadCarry = useRef<ReloadCarry | null>(null);
  const titleInput = useRef<HTMLTextAreaElement | null>(null);
  const editorPane = useRef<HTMLDivElement>(null);
  const previewPane = useRef<HTMLDivElement>(null);
  // Read モードで遅延読み込み中の Preview へスクロール復元を引き継ぐための行番号。
  const pendingReadScrollLine = useRef<number | null>(null);

  const showToast: ShowToast = useCallback((request) => {
    setToast({ id: Date.now(), message: request.message, actions: request.actions ?? [] });
  }, []);

  // 復元用の控え（crash recovery）は補助機能。更新できなくても保存は続け、持続する Inline banner で知らせる（ADR-036）。
  useEffect(() => documentService.onRecoveryWarning(setRecoveryWarning), []);

  const openFind = useCallback((query?: string) => {
    const view = editorView.current;
    if (!documentService.session || !view) return;
    if (settingsService.get().viewMode === "read") settingsService.update({ viewMode: "split" });
    const { from, to } = view.state.selection.main;
    const selected = view.hasFocus ? view.state.sliceDoc(from, to) : "";
    const initial = query ?? (selected.includes("\n") ? "" : selected);
    setFind({ query: initial });
  }, []);

  useEffect(() => setFind(null), [session?.path]);
  useEffect(() => setExternalChangeError(null), [session?.path]);
  const {
    closeDocument,
    closeDialog,
    closeGuardError,
    retryCloseGuard,
    dismissCloseGuardError,
  } = useDocumentClose(cursorRef, showToast);

  /**
   * 絶対パスで文書を開く（ADR-013）。
   *
   * Workspace の中なら通常どおり開く。外なら明示的に許可を取ってから開き、
   * Recent へ積む。許可は「ユーザーが明示的に開いたもの」だけに与える
   * （architecture.md §12）。
   */
  const openPath = useCallback(async (path: string): Promise<boolean> => {
    const root = workspaceService.store.get().snapshot?.rootPath ?? null;
    const inside = isInsideWorkspace(root, path);
    const target = inside ? path : await native.allowSingleFile(path);

    if (!(await documentService.open(target))) return false;
    if (!inside) settingsService.rememberRecent(target);

    workspaceService.setActive(target);
    setTitleDraft(null);
    setTitleError(null);
    return true;
  }, []);

  /**
   * Workspace を開く唯一の経路（ADR-016）。
   *
   * 起動時の復元・フォルダ選択・New Window・Recent の「このフォルダを Workspace として開く」が
   * ここへ集まる。履歴に積むのは Native が返した canonical な root path。
   * 呼び出し側が渡した表記のままだと、同じフォルダが別の行として並びうる。
   */
  const openWorkspacePath = useCallback(async (path: string): Promise<void> => {
    if (!(await documentService.flush())) return;
    // Workspace が変わっても、開いたままのノートには引き続き保存できるようにする。
    const current = documentService.session;
    if (current) await native.allowSingleFile(current.path);
    const snapshot = await workspaceService.open(path);
    settingsService.update({ lastWorkspace: snapshot.rootPath });
    settingsService.rememberWorkspace(snapshot.rootPath);
  }, []);

  /**
   * 履歴から開いた Workspace が見つからなかったときの後始末（ADR-016 §8）。
   *
   * 履歴の行・外から渡されたファイルの所属・起動時の復元の 3 経路が同じ判断をする。
   * 扱えたら true。それ以外の失敗は呼び出し側が受け持つ。
   */
  const forgetMissingWorkspace = useCallback(
    (entry: WorkspaceEntry, error: unknown): boolean => {
      if (!(error instanceof NativeError && error.code === "NOT_FOUND")) return false;
      settingsService.forgetWorkspace(entry.path);
      showToast({
        urgency: "action_required",
        message: `${entry.name} が見つかりません。履歴から削除しました`,
      });
      return true;
    },
    [showToast],
  );

  /**
   * 外から渡されたファイルを開く（ADR-018 §2）。
   *
   * 関連付け起動・CLI 引数・二重起動で届いたファイルの唯一の入口。
   * 現在の Workspace の外にあり、Workspace 履歴のいずれかに属していれば、
   * その Workspace へ切り替えてから開く。どれにも属さなければ従来どおり
   * 単体ファイルとして開いて Recent へ積む（ADR-013 §5）。
   */
  const openFileTarget = useCallback(
    async (path: string): Promise<void> => {
      const root = workspaceService.store.get().snapshot?.rootPath ?? null;
      const owner = isInsideWorkspace(root, path)
        ? null
        : workspaceForPath(settingsService.get().workspaces, path);

      if (owner) {
        try {
          await openWorkspacePath(owner.path);
        } catch (error) {
          // 切り替えに失敗しても、対象のファイルは単体ファイルとして開く（ADR-018 §2）。
          if (!forgetMissingWorkspace(owner, error)) {
            showToast({
              urgency: "action_required",
              message: error instanceof NativeError ? error.message : "フォルダを開けません",
            });
          }
        }
      }

      await openPath(path);
    },
    [forgetMissingWorkspace, openPath, openWorkspacePath, showToast],
  );

  /* ---------------------------------------------------------------- *
   * 起動
   * ---------------------------------------------------------------- */

  useEffect(() => {
    void (async () => {
      await settingsService.load();

      // 起動経路は 1 本に正規化されている（ADR-013）。
      // URL の query は New Window、take_launch_target は関連付け起動と CLI 引数。
      const target = targetFromLocation() ?? (await native.takeLaunchTarget().catch(() => null));

      // 渡されたファイルが属する Workspace を先に開く。無ければ前回の Workspace（ADR-018 §3）。
      const owner =
        target?.kind === "file"
          ? workspaceForPath(settingsService.get().workspaces, target.path)
          : null;

      const workspacePath =
        target?.kind === "workspace"
          ? target.path
          : (owner?.path ?? settingsService.get().lastWorkspace);

      if (workspacePath) {
        try {
          await openWorkspacePath(workspacePath);
        } catch (error) {
          // 前回の Workspace が無くなっていても起動は続ける。
          // 履歴から引いた所属先が消えていたときだけ、履歴からも外す（ADR-018 §2）。
          if (owner) forgetMissingWorkspace(owner, error);
        }
      } else if (!native.isNative()) {
        // ブラウザでの確認用。フォールバックの Workspace を開く。
        await openWorkspacePath("/notes");
      }

      if (target?.kind === "file") {
        await openPath(target.path).catch((error: unknown) => {
          // 関連付けから開いたファイルが無い・読めない場合。黙って空の画面にしない。
          showToast({
            urgency: "action_required",
            message: error instanceof NativeError ? error.message : "ファイルを開けません",
          });
        });
        return;
      }
      // Workspace を指定して開いたときは、前回のノートへは戻らない。
      if (target) return;

      const state = workspaceService.store.get();
      const metadata = state.metadata;
      if (settingsService.get().openLastNoteOnLaunch && metadata?.lastOpened) {
        const doc = state.snapshot?.documents.find(
          (d) => d.relativePath === metadata.lastOpened,
        );
        if (doc) {
          await openPath(doc.path).catch(() => {});
        }
      }
    })();
    // openPath は mount 時点の実装で足りる（依存は service 側が持つ）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* ---------------------------------------------------------------- *
   * 実行中に届く起動対象（ADR-013）
   * ---------------------------------------------------------------- */

  useEffect(() => {
    let dispose: (() => void) | undefined;
    let disposed = false;
    void native
      .onOpenTarget((target) => {
        if (disposed) return;
        void (async () => {
          if (target.kind === "workspace") {
            await openWorkspacePath(target.path).catch(() => {});
            return;
          }
          await openFileTarget(target.path).catch((error: unknown) => {
            showToast({
              urgency: "action_required",
              message: error instanceof NativeError ? error.message : "ファイルを開けません",
            });
          });
        })();
      })
      .then((fn) => {
        if (disposed) fn();
        else dispose = fn;
      });
    return () => {
      disposed = true;
      dispose?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ドロップされたものが開けなかったときだけ Native が知らせてくる。開けたときは上の経路で届く。
  useEffect(() => {
    let dispose: (() => void) | undefined;
    let disposed = false;
    void native
      .onDropRejected(() => {
        if (disposed) return;
        showToast({
          urgency: "action_required",
          message: "Markdown ファイルかフォルダをドロップしてください",
        });
      })
      .then((fn) => {
        if (disposed) fn();
        else dispose = fn;
      });
    return () => {
      disposed = true;
      dispose?.();
    };
  }, [showToast]);

  /* ---------------------------------------------------------------- *
   * この Window が開いている文書を Native へ知らせる（U-021）
   * ---------------------------------------------------------------- */

  useEffect(() => {
    void native.registerDocumentWindow(session?.path ?? null).catch(() => {});
  }, [session?.path]);

  /* ---------------------------------------------------------------- *
   * External change（U-010 / U-022）
   * ---------------------------------------------------------------- */

  useEffect(() => {
    let dispose: (() => void) | undefined;
    let disposed = false;
    void native
      .onFileChange((event) => {
        if (disposed) return;
        if (event.type === "removed") {
          documentService.handleExternalDelete(event.path);
          setExternalChangeError((current) => (current?.path === event.path ? null : current));
          void workspaceService.refresh();
          return;
        }
        if (event.type === "created") {
          void workspaceService.refresh();
          return;
        }
        void documentService
          .handleExternalChange(event.path, event.revision)
          .then(() => {
            if (disposed) return;
            setExternalChangeError((current) => (current?.path === event.path ? null : current));
          })
          .catch(() => {
            if (disposed) return;
            setExternalChangeError({
              path: event.path,
              message:
                "外部の変更を読み込めませんでした。現在の表示は古い内容の可能性があります。",
            });
          });
      })
      .then((fn) => {
        if (disposed) fn();
        else dispose = fn;
      });
    return () => {
      disposed = true;
      dispose?.();
    };
  }, []);

  /* ---------------------------------------------------------------- *
   * 即時 save（U-008）
   * ---------------------------------------------------------------- */

  useEffect(() => documentService.setAutosave(settings.autosave), [settings.autosave]);

  useEffect(() => {
    const flush = () => {
      if (settingsService.get().autosave) void documentService.flush();
      const path = documentService.session?.path;
      if (path) settingsService.rememberPosition(path, cursorRef.current);
    };
    const onBeforeUnload = () => {
      flush();
      void settingsService.flush();
    };
    window.addEventListener("blur", flush);
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      window.removeEventListener("blur", flush);
      window.removeEventListener("beforeunload", onBeforeUnload);
    };
  }, []);

  /* ---------------------------------------------------------------- *
   * カーソル位置の記憶
   * ---------------------------------------------------------------- */

  // 文書が切り替わる（または閉じる）ときに、離れる側の位置を記録する。
  // cleanup が古い path を握っているので、切替後の値を読む心配がない。
  useEffect(() => {
    pendingReadScrollLine.current = null;
    const path = session?.path;
    if (!path) return;
    return () => settingsService.rememberPosition(path, cursorRef.current);
  }, [session?.path]);

  const handlePreviewRendered = useCallback(() => {
    const lineNumber = pendingReadScrollLine.current;
    const pane = previewPane.current;
    if (lineNumber == null || !pane) return;
    const target = previewElementAtLine(pane, lineNumber);
    if (!target) return;
    pendingReadScrollLine.current = null;
    pane.scrollTo({ top: scrollTopFor(pane, target, 40) });
  }, []);

  /**
   * 開いた文書の Editor が立ち上がった直後に、前回の位置へ戻す。
   *
   * 記録が無くても選択を dispatch するのは、updateListener 経由で cursor と
   * cursorRef を新しい文書の値に揃えるため。これが無いと、触らずに次の文書へ
   * 移ったときに前の文書の位置が記録される。
   *
   * 行と桁は文書の範囲へ丸める。記録してから外で書き換わっていても近くに落ちる。
   * Read では Editor が隠れているので Preview も動かす。Split は Editor の
   * scroll に Preview が追従するので Editor だけでよい。
   */
  const restoreCursor = (view: EditorView, path: string) => {
    const remembered = settingsService.positionOf(path);
    const doc = view.state.doc;
    const lineNumber = Math.min(Math.max(1, remembered?.line ?? 1), doc.lines);
    const line = doc.line(lineNumber);
    const pos = Math.min(line.from + Math.max(1, remembered?.column ?? 1) - 1, line.to);
    view.dispatch({
      selection: { anchor: pos },
      effects: EditorView.scrollIntoView(pos, { y: "center" }),
    });

    const pane = previewPane.current;
    if (!remembered || settings.viewMode !== "read" || !pane) return;
    const target = previewElementAtLine(pane, lineNumber);
    if (target) {
      pendingReadScrollLine.current = null;
      pane.scrollTo({ top: scrollTopFor(pane, target, 40) });
    } else {
      pendingReadScrollLine.current = lineNumber;
    }
  };

  /* ---------------------------------------------------------------- *
   * 派生値
   * ---------------------------------------------------------------- */

  const slice = useMemo(
    () => detectFrontmatter(session?.text ?? ""),
    [session?.text],
  );

  // Editor は本文だけを編集する。Front Matter は Metadata UI が持つ（ADR-002）。
  // 保存時に元へ戻すため、前置き部分を保持しておく。
  const frontmatterPrefix = useRef("");
  frontmatterPrefix.current = (session?.text ?? "").slice(0, slice.bodyOffset);

  const sessionPath = session?.path ?? null;
  const sessionFilename = session?.filename ?? null;
  const documentKey = session ? `${docState.loadId}:${session.path}` : "";

  const breadcrumb = useMemo(() => {
    if (!sessionPath || !sessionFilename) return [workspace.snapshot?.name ?? "Quiet"];
    // Workspace の外のファイルに Workspace 名を出すと、所属を偽ることになる（ADR-013）。
    // 代わりに実際の親フォルダ名を見せる。
    if (!isInsideWorkspace(workspace.snapshot?.rootPath ?? null, sessionPath)) {
      return [filenameOf(parentOf(sessionPath)), sessionFilename].filter(Boolean);
    }
    const doc = workspace.snapshot?.documents.find((d) => d.path === sessionPath);
    const segments = doc?.relativePath.split("/") ?? [sessionFilename];
    return [workspace.snapshot?.name ?? "", ...segments].filter(Boolean);
  }, [sessionPath, sessionFilename, workspace.snapshot]);

  // 通常サイズは即時集計、長文は連続入力中の不要な再走査を適応デバウンスで抑える。
  const [settledCountTarget, setSettledCountTarget] = useState(() => ({
    key: documentKey,
    mode: settings.countMode,
    body: slice.body,
  }));
  const lastCountTarget = useRef({
    key: documentKey,
    mode: settings.countMode,
    body: slice.body,
  });
  const statsDelay = derivedStatsDelayMs(slice.body.length);
  let countBody: string;
  if (
    statsDelay === 0 ||
    lastCountTarget.current.key !== documentKey ||
    lastCountTarget.current.mode !== settings.countMode
  ) {
    countBody = slice.body;
  } else if (
    settledCountTarget.key === documentKey &&
    settledCountTarget.mode === settings.countMode &&
    settledCountTarget.body === slice.body
  ) {
    countBody = slice.body;
  } else {
    countBody = lastCountTarget.current.body;
  }
  lastCountTarget.current = { key: documentKey, mode: settings.countMode, body: countBody };

  useEffect(() => {
    if (countBody === slice.body) return;
    const timer = window.setTimeout(() => {
      setSettledCountTarget({ key: documentKey, mode: settings.countMode, body: slice.body });
    }, statsDelay);
    return () => window.clearTimeout(timer);
  }, [countBody, documentKey, settings.countMode, slice.body, statsDelay]);

  const count = useMemo(() => {
    if (settings.countMode === "characters") {
      // 空白と改行を除いた文字数。日本語ではこちらが実用的（U-030）。
      return countCharacters(countBody);
    }
    return countWords(countBody);
  }, [countBody, settings.countMode]);

  // Workspace の中にあるものは Notes 側に出ているので、Recent には出さない（ADR-013）。
  // 何件見せるかは Sidebar 側の畳み状態が決めるので、ここでは履歴ぶんすべて渡す。
  const recentRows = useMemo(
    () =>
      visibleRecents(settings.recentFiles, workspace.snapshot?.rootPath ?? null, RECENT_LIMIT),
    [settings.recentFiles, workspace.snapshot],
  );

  const baseDir = useMemo(() => {
    if (!sessionPath) return "";
    const sep = sessionPath.includes("\\") ? "\\" : "/";
    return sessionPath.slice(0, sessionPath.lastIndexOf(sep));
  }, [sessionPath]);

  const handleFrontmatterChange = useCallback((nextRaw: string) => {
    const current = documentService.session?.text;
    if (current != null) documentService.edit(replaceFrontmatter(current, nextRaw));
  }, []);

  /* ---------------------------------------------------------------- *
   * 操作
   * ---------------------------------------------------------------- */

  const openDocument = useCallback(async (doc: DocumentSummary) => {
    try {
      return await openPath(doc.path);
    } catch (error) {
      showToast({
        urgency: "action_required",
        message: error instanceof NativeError ? error.message : "ファイルを開けません",
      });
      return false;
    }
  }, [openPath, showToast]);

  const openRelative = useCallback((href: string) => {
    const path = relativeNoteTarget(baseDir, href);
    const target = workspace.snapshot?.documents.find((d) => d.path === path);
    if (target) void openDocument(target);
    else {
      showToast({
        urgency: "action_required",
        message: "リンク先のノートがワークスペースに見つかりません",
      });
    }
  }, [baseDir, workspace.snapshot, openDocument, showToast]);
  const live = settings.viewMode === "write" && settings.editMode === "live";
  const liveOptions = useMemo(() => live ? { baseDir, openDocument: openRelative, openTable: setTable } : undefined,
    [live, baseDir, openRelative]);

  /** Recent の行を開く。無くなっていたらその場で履歴から外す（ADR-013）。 */
  const openRecent = useCallback(
    async (file: RecentFile) => {
      try {
        await openPath(file.path);
      } catch (error) {
        if (error instanceof NativeError && error.code === "NOT_FOUND") {
          settingsService.forgetRecent(file.path);
          showToast({
            urgency: "action_required",
            message: `${file.filename} が見つかりません。履歴から削除しました`,
          });
          return;
        }
        showToast({
          urgency: "action_required",
          message: error instanceof NativeError ? error.message : "ファイルを開けません",
        });
      }
    },
    [openPath, showToast],
  );

  /** ファイルを選んで開く。Workspace の外でもよい（U-001）。 */
  const openFile = useCallback(async () => {
    const path = await native.chooseMarkdownFile();
    if (!path) return;
    try {
      await openPath(path);
    } catch (error) {
      showToast({
        urgency: "action_required",
        message: error instanceof NativeError ? error.message : "ファイルを開けません",
      });
    }
  }, [openPath, showToast]);

  const beginRename = useCallback((title: string) => {
    setTitleDraft(title);
    setTitleFocusToken((n) => n + 1);
  }, []);

  const newNote = useCallback(async () => {
    if (!workspace.snapshot) {
      showToast({ urgency: "action_required", message: "先に Workspace を開いてください" });
      return;
    }
    try {
      if (!(await documentService.flush())) return;
      const doc = await native.createDocument({});
      await workspaceService.refresh();
      if (!(await openDocument(doc))) return;
      // 作成直後は Rename 状態に入る（interactions.md §4）。
      beginRename(doc.title);
    } catch (error) {
      showToast({
        urgency: "action_required",
        message: error instanceof NativeError ? error.message : "作成できません",
      });
    }
  }, [beginRename, openDocument, showToast, workspace.snapshot]);

  /** エディタへ貼り付けた画像を保存し、Markdown に書く相対パスを返す（AUTO-050）。 */
  const savePastedImage = useCallback(
    async (file: File): Promise<string | null> => {
      const path = documentService.session?.path;
      if (!path) {
        showToast({
          urgency: "action_required",
          message: "ノートを開いてから貼り付けてください",
        });
        return null;
      }
      const filename = pastedImageFilename(new Date(), file.type);
      if (!filename) return null;
      try {
        const saved = await native.savePastedImage(path, filename, await fileToBase64(file));
        return saved.relativePath;
      } catch (error) {
        showToast({
          urgency: "action_required",
          message: error instanceof NativeError ? error.message : "画像を保存できません",
        });
        return null;
      }
    },
    [showToast],
  );

  const openWorkspace = useCallback(async () => {
    const path = await native.chooseWorkspace();
    if (!path) return;
    try {
      await openWorkspacePath(path);
    } catch (error) {
      showToast({
        urgency: "action_required",
        message: error instanceof NativeError ? error.message : "フォルダを開けません",
      });
    }
  }, [openWorkspacePath, showToast]);

  /**
   * Workspace 履歴の行を開く（ADR-016）。
   *
   * 無くなっていたらその場で履歴から外す。Recent の行と同じ扱い。
   */
  const openWorkspaceEntry = useCallback(
    async (entry: WorkspaceEntry) => {
      try {
        await openWorkspacePath(entry.path);
      } catch (error) {
        if (forgetMissingWorkspace(entry, error)) return;
        showToast({
          urgency: "action_required",
          message: error instanceof NativeError ? error.message : "フォルダを開けません",
        });
      }
    },
    [forgetMissingWorkspace, openWorkspacePath, showToast],
  );

  const onWorkspaceAction = useCallback(
    async (action: string, entry: WorkspaceEntry) => {
      try {
        switch (action) {
          case "open":
            await openWorkspaceEntry(entry);
            break;
          case "open-new-window":
            await native.openWorkspaceInNewWindow(entry.path);
            break;
          case "copy-path":
            await navigator.clipboard.writeText(entry.path);
            showToast({ urgency: "legacy_info_only", message: "パスをコピーしました" });
            break;
          case "reveal":
            await native.revealPath(entry.path);
            break;
          case "forget":
            settingsService.forgetWorkspace(entry.path);
            break;
        }
      } catch (error) {
        showToast({
          urgency: "action_required",
          message: error instanceof NativeError ? error.message : "操作に失敗しました",
        });
      }
    },
    [openWorkspaceEntry, showToast],
  );

  const commitTitle = useCallback(async () => {
    if (titleDraft == null || !session) return;
    const next = titleDraft.trim();
    setTitleDraft(null);
    if (!next || next === session.title) {
      setTitleError(null);
      return;
    }
    try {
      if (!(await documentService.rename(filenameWithExtension(next, session.filename)))) return;
      // metadata を先に読み直す。そうしないと setActive が store に残った
      // rename 前の metadata をそのまま保存し、Native 側の追従を上書きする。
      await Promise.all([workspaceService.refresh(), workspaceService.reloadMetadata()]);
      workspaceService.setActive(documentService.session?.path ?? null);
      setTitleError(null);
    } catch (error) {
      // 失敗したら元の名前へ戻す（AC-N）。
      setTitleError(error instanceof NativeError ? error.message : "名前を変更できません");
    }
  }, [session, titleDraft]);

  // Rename の成否にかかわらず本文へ移る。失敗時はタイトルが元へ戻り
  // inline error が残るので、直したくなればタイトル欄をクリックすればよい。
  useEffect(() => {
    if (bodyFocusToken === 0) return;
    editorView.current?.focus();
  }, [bodyFocusToken, session?.path]);

  useEffect(() => {
    if (titleFocusToken === 0) return;
    titleInput.current?.focus();
    titleInput.current?.select();
  }, [titleFocusToken]);

  // タイトル欄の高さ調整。inline ref だと本文入力のたびに同期 layout が走るため effect に絞る。
  useLayoutEffect(() => {
    const el = titleInput.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [titleDraft, session?.title, sessionPath]);

  /* ---------------------------------------------------------------- *
   * Split の scroll 同期（ADR-012）
   * ---------------------------------------------------------------- */

  useSyncScroll({
    editorPane,
    previewPane,
    editorView,
    // 片方しか見えていないときに同期しても意味がない。
    enabled: settings.syncScroll && settings.viewMode === "split" && session != null,
    // 文書や読込版が変わると Editor が作り直される。対応表も作り直す。
    revision: documentKey,
  });

  /* ---------------------------------------------------------------- *
   * Search All からの移動（ADR-011）
   * ---------------------------------------------------------------- */

  const openHit = useCallback(
    async (hit: SearchHit) => {
      const doc = workspace.snapshot?.documents.find((d) => d.path === hit.path);
      if (!doc) return;
      // Read では Editor が隠れている。行へ飛ぶ以上、書ける面を出す。
      if (settingsService.get().viewMode === "read") setView("split");
      if (await openDocument(doc)) setPendingHit(hit);
    },
    [openDocument, workspace.snapshot],
  );

  // 文書が開かれ、その文書の Editor が立ち上がってから選択を移す。
  // Editor は documentKey（= path）が変わったときだけ作り直されるので、
  // path も依存に入れて、作り直しの後に走らせる。
  useEffect(() => {
    if (!pendingHit || !session || session.path !== pendingHit.path) return;
    const view = editorView.current;
    if (!view) return;

    // 検索結果の行番号はファイル先頭からの通し番号。
    // Editor が持つのは本文だけなので、Front Matter の行数を引く（ADR-002）。
    const prefix = session.text.slice(0, detectFrontmatter(session.text).bodyOffset);
    const frontmatterLines = prefix === "" ? 0 : prefix.split("\n").length - 1;
    const target = Math.min(
      Math.max(1, pendingHit.line - frontmatterLines),
      view.state.doc.lines,
    );

    const line = view.state.doc.line(target);
    const from = Math.min(line.from + pendingHit.column - 1, line.to);
    const to = Math.min(from + pendingHit.length, line.to);

    view.dispatch({
      selection: EditorSelection.single(from, to),
      effects: EditorView.scrollIntoView(from, { y: "center" }),
    });
    view.focus();
    setPendingHit(null);
  }, [pendingHit, session]);

  const onContextAction = useCallback(
    async (action: string, doc: DocumentSummary) => {
      try {
        switch (action) {
          case "open":
            await openDocument(doc);
            break;
          case "open-new-window":
            await native.openInNewWindow(doc.path);
            break;
          case "rename":
            if (await openDocument(doc)) beginRename(doc.title);
            break;
          case "duplicate":
            await native.duplicateDocument(doc.path);
            await workspaceService.refresh();
            showToast({ urgency: "legacy_info_only", message: `${doc.filename} を複製しました` });
            break;
          case "copy-path":
            await navigator.clipboard.writeText(doc.path);
            showToast({ urgency: "legacy_info_only", message: "パスをコピーしました" });
            break;
          case "reveal":
            await native.revealInFileManager(doc.path);
            break;
          case "archive":
            await workspaceService.setArchived([doc.relativePath], true);
            showToast({
              urgency: "action_required",
              message: `${doc.filename} をアーカイブしました`,
              actions: [
                {
                  label: "元に戻す",
                  onClick: () => void workspaceService.setArchived([doc.relativePath], false),
                },
              ],
            });
            break;
          case "restore":
            await workspaceService.setArchived([doc.relativePath], false);
            showToast({ urgency: "legacy_info_only", message: `${doc.filename} を戻しました` });
            break;
          case "pin":
            await workspaceService.setPinned([doc.relativePath], true);
            showToast({ urgency: "legacy_info_only", message: `${doc.filename} をピン止めしました` });
            break;
          case "unpin":
            await workspaceService.setPinned([doc.relativePath], false);
            showToast({
              urgency: "legacy_info_only",
              message: `${doc.filename} のピン止めを外しました`,
            });
            break;
        }
      } catch (error) {
        showToast({
          urgency: "action_required",
          message: error instanceof NativeError ? error.message : "操作に失敗しました",
        });
      }
    },
    [beginRename, openDocument, showToast],
  );

  /**
   * まとめて選択した行への操作（ADR-024 §7）。
   *
   * 対象はその操作で実際に変わる行だけに絞る。アーカイブ済みと未アーカイブが混ざった
   * 選択でも、Undo が触っていない行まで戻してしまうことがない。
   */
  const onMultiAction = useCallback(
    async (action: string, paths: string[]) => {
      try {
        switch (action) {
          case "archive": {
            const targets = paths.filter((path) => !workspaceService.isArchived(path));
            await workspaceService.setArchived(targets, true);
            showToast({
              urgency: "action_required",
              message: `${targets.length} 件をアーカイブしました`,
              actions: [
                {
                  label: "元に戻す",
                  onClick: () => void workspaceService.setArchived(targets, false),
                },
              ],
            });
            break;
          }
          case "restore": {
            const targets = paths.filter((path) => workspaceService.isArchived(path));
            await workspaceService.setArchived(targets, false);
            showToast({ urgency: "legacy_info_only", message: `${targets.length} 件を戻しました` });
            break;
          }
          case "pin": {
            const targets = paths.filter((path) => !workspaceService.isPinned(path));
            await workspaceService.setPinned(targets, true);
            showToast({
              urgency: "legacy_info_only",
              message: `${targets.length} 件をピン止めしました`,
            });
            break;
          }
          case "unpin": {
            const targets = paths.filter((path) => workspaceService.isPinned(path));
            await workspaceService.setPinned(targets, false);
            showToast({
              urgency: "legacy_info_only",
              message: `${targets.length} 件のピン止めを外しました`,
            });
            break;
          }
          case "copy-path": {
            const documents = workspaceService.store.get().snapshot?.documents ?? [];
            const full = paths.flatMap((path) => {
              const doc = documents.find((d) => d.relativePath === path);
              return doc ? [doc.path] : [];
            });
            await navigator.clipboard.writeText(full.join("\n"));
            showToast({ urgency: "legacy_info_only", message: "パスをコピーしました" });
            break;
          }
        }
        // どの操作でも選択は解除する（ADR-024 §4）。「選択を解除」はこれだけを行う。
        setSelection(EMPTY_SELECTION);
      } catch (error) {
        showToast({
          urgency: "action_required",
          message: error instanceof NativeError ? error.message : "操作に失敗しました",
        });
      }
    },
    [showToast],
  );

  // Workspace を切り替えたら選択を捨てる（ADR-024 §4）。相対パスの指す先が変わる。
  useEffect(() => setSelection(EMPTY_SELECTION), [workspace.snapshot?.rootPath]);

  const onRecentAction = useCallback(
    async (action: string, file: RecentFile) => {
      try {
        switch (action) {
          case "open":
            await openRecent(file);
            break;
          case "open-new-window":
            await native.openInNewWindow(file.path);
            break;
          case "open-folder": {
            await openWorkspacePath(parentOf(file.path));
            await openPath(file.path);
            break;
          }
          case "copy-path":
            await navigator.clipboard.writeText(file.path);
            showToast({ urgency: "legacy_info_only", message: "パスをコピーしました" });
            break;
          case "reveal":
            // Reveal は Workspace 内か、明示的に開いたファイルにしか使えない。
            // 行を操作した時点で明示的な選択なので、ここで許可を取る。
            await native.allowSingleFile(file.path);
            await native.revealInFileManager(file.path);
            break;
          case "forget":
            settingsService.forgetRecent(file.path);
            break;
        }
      } catch (error) {
        showToast({
          urgency: "action_required",
          message: error instanceof NativeError ? error.message : "操作に失敗しました",
        });
      }
    },
    [openPath, openRecent, openWorkspacePath, showToast],
  );

  /* ---------------------------------------------------------------- *
   * TOC からの移動
   * ---------------------------------------------------------------- */

  const goToHeading = useCallback(
    (heading: { offset: number; id: string }) => {
      const mode = settings.viewMode;
      const behavior = mode === "read" && !window.matchMedia("(prefers-reduced-motion: reduce)").matches
        ? "smooth" : "instant";
      if (mode !== "read") {
        const view = editorView.current;
        if (view) {
          const line = view.state.doc.lineAt(Math.min(heading.offset, view.state.doc.length));
          // 画面外の行は DOM がまだない。描画後の実測とスクロールを CodeMirror に任せる。
          view.dispatch({
            selection: { anchor: line.from },
            effects: EditorView.scrollIntoView(line.from, { y: "start", yMargin: HEADING_MARGIN }),
          });
          view.focus();
        }
      }
      if (mode !== "write") {
        const target = document.getElementById(`${HEADING_ID_PREFIX}${heading.id}`);
        const pane = previewPane.current;
        if (target && pane) {
          pane.scrollTo({ top: scrollTopFor(pane, target, HEADING_MARGIN), behavior });
        }
      }
      setTocOpen(false);
    },
    [settings.viewMode],
  );

  /**
   * Preview のチェックボックスから本文の `[ ]` を反転させる。
   *
   * Preview は Editor と同じ本文（Front Matter を除いた文字列）を描画しているので、
   * 行番号はそのまま Editor の行に対応する。エディタの view に dispatch することで、
   * 通常の入力と同じ経路（updateListener → documentService.edit）を通り、Undo も効く。
   */
  const toggleTask = useCallback((line: number, expectedBody?: string) => {
    const view = editorView.current;
    if (!view) return;
    const doc = view.state.doc;
    // Preview が描画した本文と現在の Editor 本文の版が一致しない場合（デバウンス中・IME 未同期等）は
    // 古い行番号で別のタスクを反転させないよう拒否する。
    if (expectedBody !== undefined && doc.toString() !== expectedBody) return;
    const target = doc.line(Math.min(Math.max(line, 1), doc.lines));
    const toggled = toggleTaskLine(target.text);
    if (toggled == null) return;
    // 行ごと差し替えると、その行に置いてあるカーソルが行頭へ飛ぶ。
    // 変わるのは `[ ]` の中の 1 文字だけなので、その 1 文字だけを書き換える。
    let at = 0;
    while (at < toggled.length && toggled[at] === target.text[at]) at++;
    if (at === toggled.length) return;
    view.dispatch({
      changes: { from: target.from + at, to: target.from + at + 1, insert: toggled[at] },
    });
  }, []);

  /**
   * Preview を PDF に書き出す（ADR-021）。
   *
   * 保存先を先に決め、紙面を mount してから Native に印刷させる。
   * 完了と失敗は PrintSheet の onDone で受ける。
   */
  const exportPdf = useCallback(async () => {
    const current = documentService.session;
    if (!current) {
      showToast({ urgency: "action_required", message: "先にノートを開いてください" });
      return;
    }
    const target = await native.saveAsPdf(`${current.title}.pdf`);
    if (!target) return;
    // 書き出し中にもう一度呼ばれても、走っている紙面はそのまま。
    setPdfExport((job) => job ?? { path: target });
  }, [showToast]);

  const onPdfDone = useCallback(
    (path: string, error: unknown) => {
      setPdfExport(null);
      if (error) {
        showToast({
          urgency: "action_required",
          message: error instanceof NativeError ? error.message : "PDF を書き出せませんでした",
        });
        return;
      }
      showToast({
        urgency: "direct_response_exception",
        message: "PDF を保存しました",
        actions: [
          {
            label: "開く",
            // OS の既定のアプリで PDF そのものを開く。
            onClick: () =>
              void native
                .openPdf(path)
                .catch(() =>
                  showToast({ urgency: "action_required", message: "PDF を開けませんでした" }),
                ),
          },
          {
            label: "フォルダを開く",
            // 保存先のフォルダを開き、書き出した PDF を選択状態にする。
            onClick: () =>
              void native
                .revealPath(path)
                .catch(() =>
                  showToast({ urgency: "action_required", message: "保存先を開けませんでした" }),
                ),
          },
        ],
      });
    },
    [showToast],
  );

  /* ---------------------------------------------------------------- *
   * Commands / Shortcuts（U-029）
   * ---------------------------------------------------------------- */

  /** フォーカス / タイプライター / 集中表示の切り替え（ADR-034）。結果は Toast で短く返す。 */
  const toggleFocusSetting = useCallback(
    (key: FocusToggle) => {
      const next = !settingsService.get()[key];
      settingsService.update({ [key]: next });
      showToast({
        urgency: "legacy_info_only",
        message: `${FOCUS_TOGGLES[key].label}を${next ? "オン" : "オフ"}にしました`,
      });
    },
    [showToast],
  );

  /** Ctrl+B / サイドバーの表示切替。集中表示中なら、集中表示を解いてサイドバーを一覧まで開く（ADR-034）。 */
  const toggleSidebar = useCallback(() => {
    settingsService.update(sidebarToggle(settingsService.get()));
  }, []);

  /** コマンドパレットから現在の文書（または選択範囲）の文字数と読了目安を Toast で静かに表示する（AC-C-27）。 */
  const showReadingTime = useCallback(async () => {
    const current = documentService.session;
    if (!current) {
      showToast({ urgency: "action_required", message: "先にノートを開いてください" });
      return;
    }
    // Read モードでは Editor が非表示なので、古い選択を誤参照せず本文全体を対象にする。
    const view = settingsService.get().viewMode !== "read" ? editorView.current : null;
    const selectedText = view
      ? view.state.selection.ranges
          .filter((range) => !range.empty)
          .map((range) => view.state.sliceDoc(range.from, range.to))
          .join("\n")
      : "";
    const { calculateReadingTime, formatReadingTime } = await import(
      "@/domain/document/reading-time"
    );
    showToast({
      urgency: "direct_response_exception",
      message: formatReadingTime(calculateReadingTime(current.text, selectedText)),
    });
  }, [showToast]);

  const commands: Command[] = useMemo(
    () => [
      { id: "new", label: "新規ノート", shortcut: "Ctrl+N", run: () => void newNote() },
      { id: "save", label: "保存", shortcut: "Ctrl+S", run: () => void documentService.save() },
      {
        id: "open-workspace",
        label: "フォルダを開く",
        run: () => void openWorkspace(),
      },
      {
        id: "open-file",
        label: "ファイルを開く",
        shortcut: "Ctrl+O",
        run: () => void openFile(),
      },
      {
        id: "toggle-sidebar",
        label: "サイドバーの表示切替",
        shortcut: "Ctrl+B",
        run: toggleSidebar,
      },
      ...(Object.keys(FOCUS_TOGGLES) as FocusToggle[]).map((key) => ({
        id: key,
        label: `${FOCUS_TOGGLES[key].label}の切替`,
        shortcut: FOCUS_TOGGLES[key].shortcut,
        run: () => toggleFocusSetting(key),
      })),
      { id: "write", label: "編集画面", shortcut: "Ctrl+1", run: () => setView("write") },
      { id: "live", label: "ライブ編集", run: () => settingsService.update({ viewMode: "write", editMode: "live" }) },
      { id: "source", label: "ソース編集", run: () => settingsService.update({ viewMode: "write", editMode: "source" }) },
      { id: "split", label: "Split", shortcut: "Ctrl+2", run: () => setView("split") },
      { id: "read", label: "Read", shortcut: "Ctrl+3", run: () => setView("read") },
      { id: "settings", label: "設定", shortcut: "Ctrl+,", run: () => setSettingsOpen(true) },
      { id: "find", label: "この文書内を検索", shortcut: "Ctrl+F", run: () => openFind() },
      {
        id: "search-all",
        label: "ワークスペース内を検索",
        shortcut: "Ctrl+Shift+F",
        run: () => setSearchAllOpen(true),
      },
      { id: "toc", label: "目次", run: () => setTocOpen(true) },
      { id: "reading-time", label: "文字数と読了時間", run: () => void showReadingTime() },
      { id: "export-pdf", label: "PDFを生成", run: () => void exportPdf() },
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [exportPdf, newNote, openFile, openWorkspace, showReadingTime, toggleSidebar, toggleFocusSetting],
  );

  const setView = (mode: ViewMode) => {
    if (mode === "read") setFind(null);
    settingsService.update({ viewMode: mode });
  };

  // Escape を先に使うもの。開いている間は、まとめて選択の解除を横取りしない（ADR-024 §4）。
  const overlayOpen =
    paletteOpen ||
    find != null ||
    searchAllOpen ||
    settingsOpen ||
    tocOpen ||
    contextMenu != null ||
    multiMenu != null ||
    recentMenu != null ||
    workspaceMenu != null ||
    moreMenu != null;
  const hasSelection = selection.paths.length > 0;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (overlayOpen || !hasSelection) return;
        setSelection(EMPTY_SELECTION);
        return;
      }
      // F8 / F9 は IME の変換キーでもある。Editor が変換中なら拾わない（ADR-034）。
      const resolved = resolveShortcut(e, { composing: editorView.current?.composing ?? false });
      if (!resolved) return;
      e.preventDefault();
      if (!resolved.run) return;
      switch (resolved.shortcut) {
        case "save":
          void documentService.save();
          break;
        case "toggle-sidebar":
          toggleSidebar();
          break;
        case "toggle-focus":
          toggleFocusSetting("focusMode");
          break;
        case "toggle-typewriter":
          toggleFocusSetting("typewriterMode");
          break;
        case "toggle-zen":
          toggleFocusSetting("zenMode");
          break;
        case "palette":
          setPaletteOpen(true);
          break;
        case "find":
          openFind();
          break;
        case "search-all":
          setSearchAllOpen(true);
          break;
        case "new-note":
          void newNote();
          break;
        case "open-file":
          void openFile();
          break;
        case "settings":
          setSettingsOpen(true);
          break;
        case "view-write":
          setView("write");
          break;
        case "view-split":
          setView("split");
          break;
        case "view-read":
          setView("read");
          break;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [hasSelection, newNote, openFile, openFind, overlayOpen, toggleSidebar, toggleFocusSetting]);

  /* ---------------------------------------------------------------- *
   * Render
   * ---------------------------------------------------------------- */

  /** 競合解消や退避そのものの失敗も、元のバナーを残したまま伝える。 */
  const handleProblem = useCallback(
    async (action: () => Promise<unknown>) => {
      try {
        await action();
      } catch (error) {
        showToast({
          urgency: "data_risk_supplement",
          message: error instanceof NativeError ? error.message : "操作に失敗しました",
        });
      }
    },
    [showToast],
  );

  const retryExternalReload = useCallback(async () => {
    if (!externalChangeError) return;
    // 同じパスでも次の失敗は別の警告。押した時点の警告だけを解消・更新する。
    try {
      // reloadFromDisk を直接呼ぶと、失敗後に打鍵した未保存の本文が確認なしに置き換わる。
      // 外部変更の通知として扱い直し、dirty なら競合バナーの明示的な選択に回す。
      await documentService.retryExternalChange(externalChangeError.path);
      setExternalChangeError((current) => (current === externalChangeError ? null : current));
    } catch (error) {
      const message =
        error instanceof NativeError
          ? `外部の変更を読み込めませんでした（${error.message}）。現在の表示は古い内容の可能性があります。`
          : "外部の変更を読み込めませんでした。現在の表示は古い内容の可能性があります。";
      setExternalChangeError((current) =>
        current === externalChangeError ? { ...current, message } : current,
      );
    }
  }, [externalChangeError]);

  const problem = session?.problem ?? null;
  const problemActions = useMemo(() => {
    if (!problem || !sessionPath) return [];
    const copy = () =>
      void handleProblem(async () => {
        const current = documentService.session;
        if (current && (await saveCopy(current))) {
          showToast({ urgency: "legacy_info_only", message: "コピーを保存しました" });
        }
      });
    const close = { label: "ノートを閉じる…", onClick: () => void closeDocument() };
    switch (problem.kind) {
      case "conflict":
        return [
          { label: "自分の変更を残す", onClick: () => void handleProblem(() => documentService.keepMine()) },
          { label: "ディスクから再読込", onClick: () => void handleProblem(() => documentService.reloadFromDisk()) },
          { label: "コピーを保存…", onClick: copy },
        ];
      case "save_error":
        return [
          { label: "再試行", onClick: () => void documentService.retry() },
          { label: "名前を付けて保存…", onClick: copy },
          close,
        ];
      case "missing":
        return [
          { label: "コピーを保存…", onClick: copy },
          close,
        ];
      // Crash recovery（ADR-035）。どちらかを選ぶまでディスクへは書かない。
      case "recovered": {
        const path = sessionPath;
        const discard = () => void handleProblem(async () => {
          const text = await documentService.discardRecovered();
          if (text == null) return;
          // 破棄した本文は App Data に退避してある。ここでも取り消せるようにする。
          showToast({
            urgency: "action_required",
            message: "復元した変更を破棄しました",
            actions: [
              {
                label: "元に戻す",
                onClick: () =>
                  void handleProblem(() => documentService.undoDiscardRecovered(path, text)),
              },
            ],
          });
        });
        return [
          { label: "復元した内容で続ける", onClick: () => documentService.acceptRecovered() },
          { label: "ファイルの内容に戻す", onClick: discard },
        ];
      }
    }
  }, [problem, sessionPath, closeDocument, handleProblem, showToast]);

  const closeGuardBanner = closeGuardError ? (
    <ProblemBanner
      problem={{
        message:
          "終了時の保存確認を開始できませんでした。ウィンドウを閉じる前に手動で保存してください。",
      }}
      actions={[
        { label: "再試行", onClick: retryCloseGuard },
        { label: "閉じる", onClick: dismissCloseGuardError },
      ]}
    />
  ) : null;

  const recoveryWarningBanner = recoveryWarning ? (
    <ProblemBanner
      problem={{ message: recoveryWarning }}
      actions={[{ label: "閉じる", onClick: () => setRecoveryWarning(null) }]}
    />
  ) : null;

  const externalChangeErrorBanner =
    externalChangeError && session?.path === externalChangeError.path ? (
      <ProblemBanner
        problem={{ message: externalChangeError.message }}
        actions={[
          { label: "再読み込み", onClick: () => void retryExternalReload() },
          { label: "閉じる", onClick: () => setExternalChangeError(null) },
        ]}
      />
    ) : null;

  return (
    <>
      <div
        className="app"
        data-sidebar={settings.sidebarCollapsed ? "collapsed" : "expanded"}
        data-zen={settings.zenMode ? "true" : undefined}
      >
        <Sidebar
          documents={workspace.snapshot?.documents ?? []}
          recents={recentRows}
          workspaces={settings.workspaces}
          workspaceRoot={workspace.snapshot?.rootPath ?? null}
          workspaceName={workspace.snapshot?.name ?? null}
          archived={workspace.metadata?.archived ?? []}
          pinned={workspace.metadata?.pinned ?? []}
          expandedFolders={workspace.metadata?.expandedFolders ?? []}
          activePath={workspace.activePath}
          selection={selection}
          saveState={session?.saveState ?? "clean"}
          collapsed={settings.sidebarCollapsed}
          compact={settings.compactSidebar}
          showCreatedAt={settings.showCreatedAt}
          onToggleCollapsed={() =>
            settingsService.update({ sidebarCollapsed: !settings.sidebarCollapsed })
          }
          onSelect={(doc) => void openDocument(doc)}
          onSelectionChange={setSelection}
          onNewNote={() => void newNote()}
          onToggleFolder={(path) => workspaceService.toggleFolder(path)}
          onOpenSettings={() => setSettingsOpen(true)}
          onContextMenu={(document, position, paths) =>
            paths ? setMultiMenu({ paths, position }) : setContextMenu({ document, position })
          }
          onSelectRecent={(file) => void openRecent(file)}
          onRecentContextMenu={(file, position) => setRecentMenu({ file, position })}
          onSelectWorkspace={(entry) => void openWorkspaceEntry(entry)}
          onOpenWorkspace={() => void openWorkspace()}
          onWorkspaceContextMenu={(entry, position) => setWorkspaceMenu({ entry, position })}
        />

        <div className="main">
          <TopBar
            breadcrumb={breadcrumb}
            dirty={!!session && session.saveState !== "clean"}
            editMode={settings.editMode}
            onEditMode={editMode => settingsService.update({ viewMode: "write", editMode })}
            viewMode={settings.viewMode}
            tocOpen={tocOpen}
            onViewMode={setView}
            onToggleToc={() => setTocOpen((v) => !v)}
            onOpenPalette={() => setPaletteOpen(true)}
            onMore={(position) => setMoreMenu(position)}
            onPrefetchPreview={() => {
              void loadPreview();
            }}
            onPrefetchToc={() => {
              void loadTocPopover();
            }}
          >
            {tocOpen ? (
              <Suspense fallback={null}>
                <TocOutline
                  documentKey={documentKey}
                  body={slice.body}
                  mode={settings.viewMode}
                  editorPane={editorPane}
                  previewPane={previewPane}
                  editorView={editorView}
                  onSelect={goToHeading}
                  onClose={() => setTocOpen(false)}
                />
              </Suspense>
            ) : null}
          </TopBar>

          <main className="workspace" data-mode={settings.viewMode}
            data-live={live} data-typeface={settings.previewTypeface}>
            {session ? (
              <>
                <section className="pane editor-pane" ref={editorPane}>
                  {find ? (
                    // 選択文字列で開き直したときに入力欄へ入れ直すため、検索語を key にする。
                    <Suspense fallback={null}>
                      <FindBar
                        key={find.query}
                        view={editorView.current}
                        initialQuery={find.query}
                        focusRequest={find}
                        onClose={() => {
                          setFind(null);
                          editorView.current?.focus();
                        }}
                      />
                    </Suspense>
                  ) : null}
                  <div className="editor-wrap">
                    {settings.viewMode !== "read" ? (
                      <>
                        {closeGuardBanner}
                        {recoveryWarningBanner}
                        {externalChangeErrorBanner}
                        {session.problem ? (
                          <ProblemBanner problem={session.problem} actions={problemActions} />
                        ) : null}
                      </>
                    ) : null}

                    <div className="editor-header">
                      <textarea
                        className="title-input"
                        rows={1}
                        spellCheck={false}
                        aria-label="ファイル名"
                        value={titleDraft ?? session.title}
                        onChange={(e) => setTitleDraft(e.target.value.replace(/\n/g, ""))}
                        onFocus={() => setTitleDraft((v) => v ?? session.title)}
                        onBlur={() => void commitTitle()}
                        /*
                         * IME 変換中の Enter / Escape は横取りしない（ui/ime.ts）。
                         * ここはファイル名そのものなので、変換確定の Enter で blur すると
                         * 変換途中の文字列で Rename が走る。Escape も同様に、
                         * 変換の取り消しのつもりが編集全体の破棄になる。
                         */
                        onKeyDown={whenNotComposing((e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            setBodyFocusToken((n) => n + 1);
                            e.currentTarget.blur();
                          }
                          if (e.key === "Escape") {
                            setTitleDraft(null);
                            setTitleError(null);
                            e.currentTarget.blur();
                          }
                        })}
                        ref={titleInput}
                      />
                      {titleError ? <p className="title-error" role="alert">{titleError}</p> : null}
                      {slice.raw != null ? (
                        <Suspense
                          fallback={
                            <div style={{ minHeight: 26, marginBottom: 14 }} aria-hidden="true" />
                          }
                        >
                          <Metadata
                            compact={live}
                            raw={slice.raw}
                            onChangeRaw={handleFrontmatterChange}
                          />
                        </Suspense>
                      ) : null}
                    </div>

                    <Editor
                      live={liveOptions}
                      // 外部変更などでディスクから読み直したときも作り直す（loadId）。
                      documentKey={documentKey}
                      initialText={slice.body}
                      fontSize={settings.fontSize}
                      tabWidth={settings.tabWidth}
                      lineWrap={settings.lineWrap}
                      spellCheck={settings.spellCheck}
                      halfWidthAscii={settings.halfWidthAscii}
                      halfWidthSeparators={settings.halfWidthSeparators}
                      focusMode={settings.focusMode}
                      typewriterMode={settings.typewriterMode}
                      onChange={(body) =>
                        documentService.edit(frontmatterPrefix.current + body)
                      }
                      onPendingChange={(readBody) => {
                        const origin = editorOrigin.current;
                        if (!origin) return;
                        documentService.markPendingEdit(
                          origin.path,
                          origin.loadId,
                          () => frontmatterPrefix.current + readBody(),
                        );
                      }}
                      onCursorChange={(info) => {
                        cursorRef.current = info;
                        setCursor(info);
                      }}
                      onReady={(view) => {
                        editorView.current = view;
                        const carry = reloadCarry.current;
                        reloadCarry.current = null;
                        editorOrigin.current = { path: session.path, loadId: docState.loadId };
                        if (carry?.path === session.path && carry.loadId === docState.loadId) {
                          applyReloadCarry(view, carry, editorPane.current);
                        } else {
                          restoreCursor(view, session.path);
                        }
                      }}
                      onDispose={(view) => {
                        // 同じ文書をディスクから読み直したとき（loadId だけが変わった）に限り、
                        // 破棄する Editor の位置を写し取る。開き直し・Rename・閉じるでは使わない。
                        const origin = editorOrigin.current;
                        const next = documentService.store.get();
                        reloadCarry.current =
                          origin &&
                          next.session?.path === origin.path &&
                          next.loadId !== origin.loadId
                            ? captureReloadCarry(view, {
                                path: origin.path,
                                loadId: next.loadId,
                                scrollTop: editorPane.current?.scrollTop ?? 0,
                              })
                            : null;
                      }}
                      onPasteImage={savePastedImage}
                      onContextMenu={setEditorMenu}
                    />
                  </div>
                </section>

                <section className="pane preview-pane" ref={previewPane}>
                  {settings.viewMode === "read" ? (
                    <>
                      {closeGuardBanner}
                      {recoveryWarningBanner}
                      {externalChangeErrorBanner}
                      {session.problem ? (
                        <ProblemBanner problem={session.problem} actions={problemActions} />
                      ) : null}
                    </>
                  ) : null}
                  {settings.viewMode !== "write" ? (
                    <Suspense fallback={null}>
                      <Preview
                        documentKey={documentKey}
                        title={session.title}
                        body={slice.body}
                        frontmatterRaw={slice.raw}
                        baseDir={baseDir}
                        typeface={settings.previewTypeface}
                        copyButtons
                        onOpenDocument={openRelative}
                        onToggleTask={toggleTask}
                        onRendered={handlePreviewRendered}
                      />
                    </Suspense>
                  ) : null}
                </section>
                {compare && (
                  <Suspense>
                    <CompareView {...compare} onClose={() => setCompare(null)} />
                  </Suspense>
                )}
              </>
            ) : (
              <div className="empty-state">
                {closeGuardBanner}
                {recoveryWarningBanner}
                {workspace.snapshot ? (
                  <>
                    <p>ノートを開く</p>
                    <kbd>Ctrl+P</kbd>
                  </>
                ) : (
                  <>
                    <p>ノートがありません</p>
                    <div className="empty-state-actions">
                      <button type="button" onClick={() => void newNote()}>
                        ノートを作成
                      </button>
                      <button type="button" onClick={() => void openWorkspace()}>
                        フォルダを開く
                      </button>
                    </div>
                  </>
                )}
              </div>
            )}
          </main>

          <StatusBar
            line={cursor.line}
            column={cursor.column}
            count={count}
            countMode={settings.countMode}
            lineEnding={session?.lineEnding ?? "lf"}
            tabWidth={settings.tabWidth}
            onToggleCountMode={() =>
              settingsService.update({
                countMode: settings.countMode === "characters" ? "words" : "characters",
              })
            }
          />
        </div>
      </div>

      <Toast toast={toast} onDismiss={() => setToast(null)} />
      {closeDialog}

      {recentMenu ? (
        <Suspense fallback={null}>
          <RecentContextMenu
            file={recentMenu.file}
            position={recentMenu.position}
            onClose={() => setRecentMenu(null)}
            onAction={(action, file) => void onRecentAction(action, file)}
          />
        </Suspense>
      ) : null}

      {workspaceMenu ? (
        <Suspense fallback={null}>
          <WorkspaceContextMenu
            entry={workspaceMenu.entry}
            position={workspaceMenu.position}
            onClose={() => setWorkspaceMenu(null)}
            onAction={(action, entry) => void onWorkspaceAction(action, entry)}
          />
        </Suspense>
      ) : null}

      {contextMenu ? (
        <Suspense fallback={null}>
          <FileContextMenu
            document={contextMenu.document}
            position={contextMenu.position}
            archived={workspaceService.isArchived(contextMenu.document.relativePath)}
            pinned={workspaceService.isPinned(contextMenu.document.relativePath)}
            onClose={() => setContextMenu(null)}
            onAction={(action, doc) => void onContextAction(action, doc)}
          />
        </Suspense>
      ) : null}

      {editorMenu ? (
        <Suspense fallback={null}>
          <EditorContextMenu
            onTable={setTable}
            target={editorMenu}
            view={editorView.current}
            onSearch={openFind}
            onError={(message) => showToast({ urgency: "action_required", message })}
            onClose={() => setEditorMenu(null)}
          />
        </Suspense>
      ) : null}

      {table ? (
        <Suspense fallback={null}>
          <TableDialog target={table} onClose={() => setTable(null)} />
        </Suspense>
      ) : null}

      {multiMenu ? (
        <Suspense fallback={null}>
          <MultiFileContextMenu
            paths={multiMenu.paths}
            position={multiMenu.position}
            archived={workspace.metadata?.archived ?? []}
            pinned={workspace.metadata?.pinned ?? []}
            onClose={() => setMultiMenu(null)}
            onAction={(action, paths) => void onMultiAction(action, paths)}
          />
        </Suspense>
      ) : null}

      {moreMenu ? (
        <div
          className="context-menu"
          role="menu"
          style={{ left: moreMenu.x, top: moreMenu.y }}
          onMouseLeave={() => setMoreMenu(null)}
        >
          {/* Front Matter がない文書にだけ出す導線（U-018）。常設ボタンは増やさない。 */}
          {session && slice.raw == null ? (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                documentService.edit(addFrontmatter(session.text));
                setMoreMenu(null);
              }}
            >
              Metadata を追加
            </button>
          ) : null}
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              openFind();
              setMoreMenu(null);
            }}
          >
            この文書内を検索
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setSearchAllOpen(true);
              setMoreMenu(null);
            }}
          >
            ワークスペース内を検索
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              void openWorkspace();
              setMoreMenu(null);
            }}
          >
            フォルダを開く…
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setSettingsOpen(true);
              setMoreMenu(null);
            }}
          >
            設定
          </button>
        </div>
      ) : null}

      {searchAllOpen ? (
        <Suspense fallback={null}>
          <SearchAllPanel
            hasWorkspace={workspace.snapshot != null}
            includeArchived={settings.searchIncludeArchived}
            onIncludeArchivedChange={(value) =>
              settingsService.update({ searchIncludeArchived: value })
            }
            onOpenHit={(hit) => void openHit(hit)}
            onClose={() => setSearchAllOpen(false)}
          />
        </Suspense>
      ) : null}

      {settingsOpen ? (
        <Suspense fallback={null}>
          <SettingsModal onClose={closeSettings} />
        </Suspense>
      ) : null}

      {pdfExport && session ? (
        <Suspense fallback={null}>
          <PrintSheet
            path={pdfExport.path}
            title={session.title}
            body={slice.body}
            frontmatterRaw={slice.raw}
            baseDir={baseDir}
            onDone={onPdfDone}
          />
        </Suspense>
      ) : null}

      {paletteOpen ? (
        <Suspense fallback={null}>
          <CommandPalette
            commands={commands}
            documents={workspace.snapshot?.documents ?? []}
            onOpenDocument={(doc) => void openDocument(doc)}
            onClose={() => setPaletteOpen(false)}
          />
        </Suspense>
      ) : null}
    </>
  );
}
