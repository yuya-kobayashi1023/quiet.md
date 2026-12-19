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
import { Sidebar } from "@/features/sidebar/Sidebar";
import { StatusBar, TopBar } from "@/features/shell/TopBar";
import { saveCopy, useDocumentClose } from "@/features/shell/use-document-close";
import { Editor } from "@/features/editor/Editor";
import type { EditorContextTarget } from "@/features/editor/EditorContextMenu";
import {
  applyReloadCarry,
  captureReloadCarry,
  type ReloadCarry,
} from "@/features/editor/reload-carry";
import type { AppCommandActions } from "./AppCommandPalette";
import type { SearchHit } from "@/features/search/SearchAllPanel";
import type { TableTarget } from "@/features/editor/table-edit";
import {
  ProblemBanner,
  QuietStatus,
  Toast,
  type ShowToast,
  type ToastState,
} from "@/ui/components/Banner";
import { whenNotComposing } from "@/ui/ime";
import { preloadable, preloadWhenIdle } from "@/ui/preloadable";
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
import {
  filenameWithExtension,
  type DocumentSummary,
} from "@/domain/document/types";
import {
  filenameOf,
  isInsideWorkspace,
  parentOf,
  RECENT_LIMIT,
  visibleRecents,
  type RecentFile,
} from "@/domain/document/recents";
import { workspaceForPath, type WorkspaceEntry } from "@/domain/document/workspaces";
import { EMPTY_SELECTION, type SidebarSelection } from "@/domain/document/selection";
import type { SidebarActionDeps } from "./sidebar-actions";
import {
  CONFLICT_CHANGED_MESSAGE,
  documentService,
  type ConflictCompare as ConflictVersions,
  type ConflictOutcome,
} from "@/services/document-service";
import { settingsService, type ViewMode } from "@/services/settings-service";
import { workspaceService } from "@/services/workspace-service";
import * as native from "@/services/native-bridge";
import { NativeError } from "@/domain/document/errors";
import { resolveShortcut } from "@/features/shell/shortcuts";
import {
  focusToggleFeedback,
  sidebarToggle,
  type FocusToggle,
} from "@/features/shell/focus-toggles";
import "@/ui/global.css";
import type { CompareViewProps } from "@/features/compare/CompareView";
import "@/ui/components/context-menu.css";

const loadPreview = () => import("@/features/preview/Preview");
const loadDeferredEditing = () => import("./deferred-editing");
const loadTocPopover = () => import("@/features/toc/TocPopover");
const loadSidebarActions = () => import("./sidebar-actions");
type SidebarActions = Awaited<ReturnType<typeof loadSidebarActions>>;
const loadSidebarContextMenus = () => {
  // メニューを出すと同時に、選んだときに使う操作も読み始める。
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

const Preview = lazy(() => loadPreview().then((m) => ({ default: m.Preview })));
const loadPrintSheet = () => import("@/features/preview/PrintSheet");
const PrintSheet = lazy(() => loadPrintSheet().then((m) => ({ default: m.PrintSheet })));
const Metadata = lazy(() =>
  import("@/features/frontmatter/Metadata").then((m) => ({ default: m.Metadata })),
);
const TocOutline = lazy(() => loadTocPopover().then((m) => ({ default: m.TocOutline })));
/*
 * 入力欄を持つ画面。起動して手が空いたら先読みし（preloadWhenIdle）、初めて開いたときも
 * 同じ描画で入力欄を出す。開くキーの直後に打った文字（IME を含む）を本文へ取りこぼさない。
 */
const TableDialog = preloadable(() =>
  import("@/features/editor/TableDialog").then((m) => m.TableDialog),
);
const SettingsModal = preloadable(() =>
  import("@/features/settings/SettingsModal").then((m) => m.SettingsModal),
);
const CommandPalette = preloadable(() =>
  import("./AppCommandPalette").then((m) => m.AppCommandPalette),
);
const FindBar = preloadable(() => import("@/features/search/FindBar").then((m) => m.FindBar));
const SearchAllPanel = preloadable(() =>
  import("@/features/search/SearchAllPanel").then((m) => m.SearchAllPanel),
);
// 比べる画面（ADR-038 / ADR-037）。画面ごと遅延読み込みし、Entry に置くのはこの呼び出しだけ。
const CompareView = lazy(() => import("@/features/compare/CompareView"));
const ConflictCompare = lazy(() => import("@/features/compare/ConflictCompare"));
const MoreMenu = preloadable(() => import("@/features/shell/MoreMenu").then((m) => m.MoreMenu));
const SyncScroll = lazy(() =>
  import("@/features/shell/SyncScroll").then((m) => ({ default: m.SyncScroll })),
);
const EditorContextMenu = lazy(() =>
  import("@/features/editor/EditorContextMenu").then((m) => ({ default: m.EditorContextMenu })),
);

const COPY_SAVED_MSG = "コピーを保存しました";
const OPEN_FILE_ERR = "ファイルを開けません";
const OPEN_FOLDER_ERR = "フォルダを開けません";

const errorMessage = (error: unknown, fallback = "操作に失敗しました"): string =>
  error instanceof NativeError ? error.message : fallback;

type QuietTuple = readonly [
  seq: number,
  srMessage: string,
  statusCue?: string,
  flashPaths?: readonly string[],
];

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
  // 比べる画面（履歴の入口は PR6）。開発時だけ E2E から直接開ける。競合の比べる画面は conflictView。
  const [compare, setCompare] = useState<Omit<CompareViewProps, "onClose"> | null>(null);
  if (import.meta.env.DEV) (window as { __quietCompare?: unknown }).__quietCompare = setCompare;
  /** 競合の比べる画面（ADR-038）。入口は競合の banner と Command Palette の「差分を見る」。 */
  const [conflictView, setConflictView] = useState<{ versions: ConflictVersions; notice?: string; seq: number } | null>(null);
  const [searchAllOpen, setSearchAllOpen] = useState(false);
  /** Search All から飛んできた行き先。文書を開いた後に消費する。 */
  const [pendingHit, setPendingHit] = useState<SearchHit | null>(null);
  /** PDF 書き出し中の保存先。紙面（PrintSheet）はこれが入っている間だけ mount する（ADR-021）。 */
  const [pdfExport, setPdfExport] = useState<{ path: string } | null>(null);
  const [moreMenu, setMoreMenu] = useState<{ x: number; y: number } | null>(null);
  const [toast, setToast] = useState<ToastState | null>(null);
  const [quiet, setQuiet] = useState<QuietTuple | null>(null);
  const quietSeq = useRef(0);
  const quietTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** コピーを保存した直後の文書。quiet の枠に入れると、次の静かな通知でバナーの Check がすぐ消える。 */
  const [copied, setCopied] = useState<{ path: string } | null>(null);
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

  useEffect(
    () =>
      preloadWhenIdle(
        [
          CommandPalette.preload,
          FindBar.preload,
          SearchAllPanel.preload,
          SettingsModal.preload,
          TableDialog.preload,
          MoreMenu.preload,
          loadDeferredEditing,
          loadSidebarActions,
        ],
        "app",
      ),
    [],
  );

  /** 緊急でない完了・切替の静かなフィードバック（ADR-036）。約 2 秒で自動消去する。 */
  const notifyQuiet = useCallback(
    (msg: string, cue?: string | true, paths?: readonly string[]) => {
      if (quietTimer.current) clearTimeout(quietTimer.current);
      const seq = ++quietSeq.current;
      setQuiet([seq, msg, cue === true ? msg : cue, paths]);
      quietTimer.current = setTimeout(() => {
        quietTimer.current = null;
        setQuiet(null);
      }, 2000);
    },
    [],
  );

  useEffect(
    () => () => {
      if (quietTimer.current) clearTimeout(quietTimer.current);
    },
    [],
  );

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(null), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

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
              message: errorMessage(error, OPEN_FOLDER_ERR),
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
            message: errorMessage(error, OPEN_FILE_ERR),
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
              message: errorMessage(error, OPEN_FILE_ERR),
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
        message: errorMessage(error, OPEN_FILE_ERR),
      });
      return false;
    }
  }, [openPath, showToast]);

  const openRelative = useCallback((href: string) => {
    const open = (path: string | null) => {
      const target = workspace.snapshot?.documents.find((d) => d.path === path);
      if (target) void openDocument(target);
      else {
        showToast({
          urgency: "action_required",
          message: "リンク先のノートがワークスペースに見つかりません",
        });
      }
    };
    loadDeferredEditing().then((m) => open(m.relativeNoteTarget(baseDir, href)), () => open(null));
  }, [baseDir, workspace.snapshot, openDocument, showToast]);
  const live = settings.viewMode === "write" && settings.editMode === "live";
  const liveOptions = useMemo(() => live ? { baseDir, openDocument: openRelative, openTable: setTable } : undefined,
    [live, baseDir, openRelative]);

  /** ファイルを選んで開く。Workspace の外でもよい（U-001）。 */
  const openFile = useCallback(async () => {
    const path = await native.chooseMarkdownFile();
    if (!path) return;
    try {
      await openPath(path);
    } catch (error) {
      showToast({
        urgency: "action_required",
        message: errorMessage(error, OPEN_FILE_ERR),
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
        message: errorMessage(error, "作成できません"),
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
      try {
        return await (await loadDeferredEditing()).savePastedImage(path, file, showToast);
      } catch {
        showToast({ urgency: "action_required", message: "画像を保存できません" });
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
        message: errorMessage(error, OPEN_FOLDER_ERR),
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
          message: errorMessage(error, OPEN_FOLDER_ERR),
        });
      }
    },
    [forgetMissingWorkspace, openWorkspacePath, showToast],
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
      setTitleError(errorMessage(error, "名前を変更できません"));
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

  // 片方しか見えていないときに同期しても意味がない。Split 以外では読み込みもしない（SyncScroll）。
  const syncScroll = settings.syncScroll && settings.viewMode === "split" && session != null;

  /* ---------------------------------------------------------------- *
   * Search All からの移動（ADR-011）
   * ---------------------------------------------------------------- */

  /** Search All の結果を開く。行の選択は Editor が立ち上がってから（pendingHit）。 */
  const openHit = (hit: SearchHit) => {
    const doc = workspace.snapshot?.documents.find((d) => d.path === hit.path);
    if (!doc) return;
    // Read では Editor が隠れている。行へ飛ぶ以上、書ける面を出す。
    if (settingsService.get().viewMode === "read") setView("split");
    void openDocument(doc).then((opened) => opened && setPendingHit(hit));
  };

  // 文書が開かれ、その文書の Editor が立ち上がってから選択を移す。
  // Editor は documentKey（= path）が変わったときだけ作り直されるので、
  // path も依存に入れて、作り直しの後に走らせる。
  useEffect(() => {
    if (!pendingHit || !session || session.path !== pendingHit.path) return;
    const view = editorView.current;
    if (!view) return;
    const text = session.text;
    setPendingHit(null);
    loadDeferredEditing().then(
      (m) => {
        // 読み込みの間に文書が替わっていたら動かさない。
        if (editorView.current === view) m.selectSearchHit(view, text, pendingHit);
      },
      () => {},
    );
  }, [pendingHit, session]);

  // Workspace を切り替えたら選択を捨てる（ADR-024 §4）。相対パスの指す先が変わる。
  useEffect(() => setSelection(EMPTY_SELECTION), [workspace.snapshot?.rootPath]);

  /**
   * サイドバーの右クリックメニューで選んだ操作（sidebar-actions.ts）。
   * メニューを開くときに先読みしているので、選んだ時点ではほぼ読み込み済み。
   */
  const runSidebarAction = (
    run: (actions: SidebarActions, deps: SidebarActionDeps) => Promise<void>,
  ) => {
    const deps: SidebarActionDeps = {
      showToast,
      notifyQuiet,
      openDocument,
      beginRename,
      openPath,
      openWorkspacePath,
      openWorkspaceEntry,
      clearSelection: () => setSelection(EMPTY_SELECTION),
    };
    loadSidebarActions()
      .then((actions) => run(actions, deps))
      // 読み込みの失敗。操作そのものの失敗は run の中で Toast にしている。
      .catch(() => showToast({ urgency: "action_required", message: "操作に失敗しました" }));
  };

  /* ---------------------------------------------------------------- *
   * TOC からの移動
   * ---------------------------------------------------------------- */

  const goToHeading = useCallback(
    (heading: { offset: number; id: string }) => {
      const mode = settings.viewMode;
      loadDeferredEditing().then(
        (m) => m.goToHeading(heading, mode, editorView.current, previewPane.current),
        () => {},
      );
      setTocOpen(false);
    },
    [settings.viewMode],
  );

  /** Preview のチェックボックスから本文の `[ ]` を反転させる（deferred-editing.ts）。 */
  const toggleTask = useCallback((line: number, expectedBody?: string) => {
    const view = editorView.current;
    if (!view) return;
    loadDeferredEditing().then(
      (m) => {
        if (editorView.current === view) m.toggleTaskInEditor(view, line, expectedBody);
      },
      () => {},
    );
  }, []);

  /** PDF 書き出し（ADR-021）の完了と失敗。書き出しの開始はコマンドパレット（AppCommandPalette）。 */
  const onPdfDone = useCallback(
    (path: string, error: unknown) => {
      setPdfExport(null);
      // 結果の文言は PrintSheet のモジュールにある。ここに来る時点で読み込み済み。
      loadPrintSheet()
        .then((m) => m.notifyPdfDone(showToast, path, error))
        .catch(() =>
          showToast({ urgency: "action_required", message: "PDF の書き出しの結果を表示できませんでした" }),
        );
    },
    [showToast],
  );

  /* ---------------------------------------------------------------- *
   * Commands / Shortcuts（U-029）
   * ---------------------------------------------------------------- */

  /** フォーカス / タイプライター / 集中表示の切り替え（ADR-034 / ADR-036）。Toast は使わない。 */
  const toggleFocusSetting = useCallback(
    (key: FocusToggle) => {
      const current = settingsService.get();
      const next = !current[key];
      settingsService.update({ [key]: next });
      notifyQuiet(
        ...focusToggleFeedback(key, next, current.viewMode, documentService.session != null),
      );
    },
    [notifyQuiet],
  );

  /** Ctrl+B / サイドバーの表示切替。集中表示中なら、集中表示を解いてサイドバーを一覧まで開く（ADR-034）。 */
  const toggleSidebar = useCallback(() => {
    settingsService.update(sidebarToggle(settingsService.get()));
  }, []);

  /** コマンドパレットに渡す操作（AppCommandPalette）。一覧そのものはパレットと一緒に読み込む。 */
  const commandActions: AppCommandActions = {
    newNote: () => void newNote(),
    openWorkspace: () => void openWorkspace(),
    openFile: () => void openFile(),
    toggleSidebar,
    toggleFocusSetting,
    setView: (mode) => setView(mode),
    openSettings: () => setSettingsOpen(true),
    openFind: () => openFind(),
    openSearchAll: () => setSearchAllOpen(true),
    openToc: () => setTocOpen(true),
    // 書き出し中にもう一度呼ばれても、走っている紙面はそのまま。
    startPdfExport: (path) => setPdfExport((job) => job ?? { path }),
    showToast,
    editorView: () => editorView.current,
    // 競合の間だけ候補に出す（ADR-038 §1）。
    openConflictDiff: session?.problem?.kind === "conflict" ? () => void handleProblem(() => openConflictDiff()) : undefined,
  };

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
          message: errorMessage(error),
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

  /**
   * 競合の比べる画面を開く（ADR-038 §1 / §4）。IME の変換中は開かず、確定か取り消しのあと、同期した本文で開く（AC-T-10）。
   * 開く直前の入力は documentService が recovery snapshot にすぐ書く（AC-T-11）。
   */
  const openConflictDiff = useCallback(async (notice?: string) => {
    let versions: ConflictVersions | null;
    let view = editorView.current;
    do {
      const { contentDOM } = view ?? {};
      if (view?.compositionStarted) {
        await new Promise<void>((resolve) =>
          contentDOM!.addEventListener("compositionend", () => setTimeout(resolve, 0), { once: true }),
        );
      }
      versions = await documentService.openConflictCompare();
      // 読み込みを待つあいだに変換が始まったら、確定してから開き直す。
      view = editorView.current;
    } while (versions && view?.compositionStarted);
    if (versions) setConflictView((c) => ({ versions, notice, seq: (c?.seq ?? 0) + 1 }));
  }, []);

  /** 開いている比較を作り直す。失敗したら古い比較を閉じ、競合の banner に理由を残す（例外を外へ出さない）。 */
  const reopenConflictDiff = useCallback((notice?: string) => {
    openConflictDiff(notice).catch(() => setConflictView(null));
  }, [openConflictDiff]);

  // 部分的な取り込みの結果が本文になった瞬間に、Editor を同じ本文にそろえる（1 回の変更なので Ctrl+Z で決める前に
  // 戻せる）。documentService が決着と同じ同期区間で呼ぶ。書けたあとで競合に戻った（外で変わった・確かめられない）ときも
  // 呼ばれる。決める操作の完了（控えの片付けのあと）まで遅らせると、そのあいだの追記が結果を上書きする。
  const showDecided = useCallback((content: string) => {
    const view = editorView.current;
    const { bodyOffset } = detectFrontmatter(content);
    const body = content.slice(bodyOffset);
    frontmatterPrefix.current = content.slice(0, bodyOffset);
    if (view && view.state.doc.toString() !== body) {
      // 読み取り専用（locked）のあいだも、この変更だけは通す。
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: body }, filter: false });
    }
  }, []);

  const onConflictDecided = useCallback(
    (outcome: ConflictOutcome) => {
      if (outcome === "changed") {
        // B 以降に外で変わった。差分を今のディスクの版で作り直し、選び直させる（AC-T-8）。
        reopenConflictDiff(CONFLICT_CHANGED_MESSAGE);
        return;
      }
      // 失敗したときは閉じて、競合の banner に理由を見せる。
      setConflictView(null);
      if (outcome !== "resolved") return;
      // 決めたあとの通知は出さない。支援技術にだけ伝える（ADR-038 §3・AC-R-6）。
      notifyQuiet("競合を解決しました");
    },
    [reopenConflictDiff, notifyQuiet],
  );

  // 比べている文書が替わった・ほかの経路で競合が解けたら閉じる（決めずに閉じても両方の本文は残っている）。
  const conflictPath = conflictView?.versions.path ?? null;
  const conflictSaveState = session?.saveState;
  useEffect(() => {
    if (conflictPath == null) return;
    if (sessionPath !== conflictPath || conflictSaveState === "clean" || conflictSaveState === "missing") {
      setConflictView(null);
    }
  }, [conflictPath, sessionPath, conflictSaveState]);

  const problem = session?.problem ?? null;
  const copySaved = copied != null && copied.path === sessionPath;
  const problemActions = useMemo(() => {
    if (!problem || !sessionPath) return [];
    const copy = () =>
      void handleProblem(async () => {
        const current = documentService.session;
        if (current && (await saveCopy(current))) {
          notifyQuiet(COPY_SAVED_MSG);
          setCopied({ path: current.path });
        }
      });
    const copyAction = (label: string) => ({
      label,
      onClick: copy,
      done: copySaved ? COPY_SAVED_MSG : undefined,
    });
    const close = { label: "ノートを閉じる…", onClick: () => void closeDocument() };
    switch (problem.kind) {
      case "conflict": {
        const keepMine = () => void handleProblem(() => documentService.keepMine());
        // 迷ったときにまず押すものを先頭に置く（ADR-038 §1）。
        const diff = { label: "差分を見る", onClick: () => void handleProblem(() => openConflictDiff()) };
        // 外部の版を履歴に残せなかった（ADR-038 §3・AC-T-6）。控えなしで上書きする操作は出さない。
        // 「もう一度試す」も外部の版を残してから書く。大きすぎて残せないときは再試行しても残せないので出さない。
        if (problem.notKept) {
          return [
            diff,
            ...(problem.notKept === "failed" ? [{ label: "もう一度試す", onClick: keepMine }] : []),
            { label: "ディスクから再読込", onClick: () => void handleProblem(() => documentService.reloadFromDisk()) },
            copyAction("コピーを保存…"),
          ];
        }
        return [
          diff,
          { label: "自分の変更を残す", onClick: keepMine },
          { label: "ディスクから再読込", onClick: () => void handleProblem(() => documentService.reloadFromDisk()) },
          copyAction("コピーを保存…"),
        ];
      }
      case "save_error":
        return [
          { label: "再試行", onClick: () => void documentService.retry() },
          copyAction("名前を付けて保存…"),
          close,
        ];
      case "missing":
        return [
          copyAction("コピーを保存…"),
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
  }, [problem, sessionPath, copySaved, closeDocument, handleProblem, notifyQuiet, showToast, openConflictDiff]);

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

  const statusCue: readonly [number, string] | null = quiet?.[2] ? [quiet[0], quiet[2]] : null;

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
          flash={quiet?.[3]}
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
          onSelectRecent={(file) => runSidebarAction((m, deps) => m.openRecent(deps, file))}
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
            cue={settings.zenMode ? statusCue : null}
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
                      locked={docState.deciding}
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
                {conflictView && (
                  <Suspense>
                    <ConflictCompare
                      key={conflictView.seq}
                      versions={conflictView.versions}
                      notice={conflictView.notice}
                      onShow={showDecided}
                      onStale={reopenConflictDiff}
                      onDecided={onConflictDecided}
                      onClose={() => setConflictView(null)}
                    />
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
            cue={settings.zenMode ? null : statusCue}
            onToggleCountMode={() =>
              settingsService.update({
                countMode: settings.countMode === "characters" ? "words" : "characters",
              })
            }
          />
        </div>
      </div>

      {syncScroll ? (
        <Suspense fallback={null}>
          <SyncScroll
            editorPane={editorPane}
            previewPane={previewPane}
            editorView={editorView}
            enabled
            // 文書や読込版が変わると Editor が作り直される。対応表も作り直す。
            revision={documentKey}
          />
        </Suspense>
      ) : null}

      <QuietStatus message={quiet?.[1] ?? ""} seq={quiet?.[0] ?? 0} />
      <Toast toast={toast} onDismiss={() => setToast(null)} />
      {closeDialog}

      {recentMenu ? (
        <Suspense fallback={null}>
          <RecentContextMenu
            file={recentMenu.file}
            position={recentMenu.position}
            onClose={() => setRecentMenu(null)}
            onAction={(action, file) =>
              runSidebarAction((m, deps) => m.runRecentAction(deps, action, file))
            }
          />
        </Suspense>
      ) : null}

      {workspaceMenu ? (
        <Suspense fallback={null}>
          <WorkspaceContextMenu
            entry={workspaceMenu.entry}
            position={workspaceMenu.position}
            onClose={() => setWorkspaceMenu(null)}
            onAction={(action, entry) =>
              runSidebarAction((m, deps) => m.runWorkspaceAction(deps, action, entry))
            }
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
            onAction={(action, doc) =>
              runSidebarAction((m, deps) => m.runFileAction(deps, action, doc))
            }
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
            onAction={(action, paths) =>
              runSidebarAction((m, deps) => m.runMultiAction(deps, action, paths))
            }
          />
        </Suspense>
      ) : null}

      {moreMenu ? (
        <Suspense fallback={null}>
          <MoreMenu
            position={moreMenu}
            canAddMetadata={session != null && slice.raw == null}
            onAddMetadata={() => {
              const current = documentService.session;
              if (current) documentService.edit(addFrontmatter(current.text));
            }}
            onFind={() => openFind()}
            onSearchAll={() => setSearchAllOpen(true)}
            onOpenWorkspace={() => void openWorkspace()}
            onOpenSettings={() => setSettingsOpen(true)}
            onClose={() => setMoreMenu(null)}
          />
        </Suspense>
      ) : null}

      {searchAllOpen ? (
        <Suspense fallback={null}>
          <SearchAllPanel
            hasWorkspace={workspace.snapshot != null}
            includeArchived={settings.searchIncludeArchived}
            onIncludeArchivedChange={(value) =>
              settingsService.update({ searchIncludeArchived: value })
            }
            onOpenHit={openHit}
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
            actions={commandActions}
            documents={workspace.snapshot?.documents ?? []}
            onOpenDocument={(doc) => void openDocument(doc)}
            onClose={() => setPaletteOpen(false)}
          />
        </Suspense>
      ) : null}
    </>
  );
}
