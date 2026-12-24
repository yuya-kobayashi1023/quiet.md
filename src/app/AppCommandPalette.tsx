/**
 * App のコマンド一覧を載せたコマンドパレット（U-029）。
 *
 * コマンドの一覧と「文字数と読了時間」はパレットを開くまで要らないので、
 * パレットと一緒に遅延読み込みする（docs/knowledge/lazy-loading-entry-budget.md）。
 * App からは操作の関数だけを受け取る。
 */

import type { EditorView } from "@codemirror/view";
import type { DocumentSummary } from "@/domain/document/types";
import type { ShowToast } from "@/ui/components/Banner";
import { CommandPalette, type Command } from "@/features/command-palette/CommandPalette";
import { canFormatTableAt, formatTableAt } from "@/features/editor/table-edit";
import { FOCUS_TOGGLES, type FocusToggle } from "@/features/shell/focus-toggles";
import { documentService } from "@/services/document-service";
import * as native from "@/services/native-bridge";
import { settingsService, type ViewMode } from "@/services/settings-service";

export interface AppCommandActions {
  newNote: () => void;
  openWorkspace: () => void;
  openFile: () => void;
  toggleSidebar: () => void;
  toggleFocusSetting: (key: FocusToggle) => void;
  setView: (mode: ViewMode) => void;
  openSettings: () => void;
  openFind: () => void;
  openSearchAll: () => void;
  openToc: () => void;
  /** PDF の書き出しを始める（ADR-021）。紙面は App が mount する。 */
  startPdfExport: (path: string) => void;
  showToast: ShowToast;
  /** いまの Editor。Read では隠れているので使わない。 */
  editorView: () => EditorView | null;
  /** 競合の比べる画面を開く（ADR-038 §1）。競合の間だけ渡し、そのときだけ候補に出す。 */
  openConflictDiff?: () => void;
  /** 変更履歴の一覧を開く（ADR-037 §4）。文書を開いている間だけ候補に出す。 */
  openHistory: () => void;
}

interface Props {
  actions: AppCommandActions;
  documents: DocumentSummary[];
  onOpenDocument: (doc: DocumentSummary) => void;
  onClose: () => void;
}

/** 現在の文書（または選択範囲）の文字数と読了目安を Toast で静かに表示する（AC-C-27）。 */
async function showReadingTime(actions: AppCommandActions): Promise<void> {
  const { showToast } = actions;
  const current = documentService.session;
  if (!current) {
    showToast({ urgency: "action_required", message: "先にノートを開いてください" });
    return;
  }
  // Read モードでは Editor が非表示なので、古い選択を誤参照せず本文全体を対象にする。
  const view = settingsService.get().viewMode !== "read" ? actions.editorView() : null;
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
}

/**
 * Preview を PDF に書き出す（ADR-021）。
 *
 * 保存先を先に決め、紙面を mount してから Native に印刷させる。
 * 完了と失敗は PrintSheet の onDone で受ける。
 */
async function exportPdf(actions: AppCommandActions): Promise<void> {
  const current = documentService.session;
  if (!current) {
    actions.showToast({ urgency: "action_required", message: "先にノートを開いてください" });
    return;
  }
  const target = await native.saveAsPdf(`${current.title}.pdf`);
  if (target) actions.startPdfExport(target);
}

export function appCommands(actions: AppCommandActions): Command[] {
  const a = actions;
  const activeView =
    settingsService.get().viewMode !== "read" && typeof a.editorView === "function"
      ? a.editorView()
      : null;
  const canFormatTable =
    activeView !== null &&
    !activeView.composing &&
    canFormatTableAt(activeView.state, activeView.state.selection.main.head);
  return [
    ...(a.openConflictDiff ? [{ id: "conflict-diff", label: "差分を見る", run: a.openConflictDiff }] : []),
    ...(documentService.session ? [{ id: "history", label: "変更履歴…", run: a.openHistory }] : []),
    { id: "new", label: "新規ノート", shortcut: "Ctrl+N", run: a.newNote },
    { id: "save", label: "保存", shortcut: "Ctrl+S", run: () => void documentService.save() },
    { id: "open-workspace", label: "フォルダを開く", run: a.openWorkspace },
    { id: "open-file", label: "ファイルを開く", shortcut: "Ctrl+O", run: a.openFile },
    {
      id: "toggle-sidebar",
      label: "サイドバーの表示切替",
      shortcut: "Ctrl+B",
      run: a.toggleSidebar,
    },
    ...(Object.keys(FOCUS_TOGGLES) as FocusToggle[]).map((key) => ({
      id: key,
      label: `${FOCUS_TOGGLES[key].label}の切替`,
      shortcut: FOCUS_TOGGLES[key].shortcut,
      run: () => a.toggleFocusSetting(key),
    })),
    { id: "write", label: "編集画面", shortcut: "Ctrl+1", run: () => a.setView("write") },
    { id: "live", label: "ライブ編集", run: () => settingsService.update({ viewMode: "write", editMode: "live" }) },
    { id: "source", label: "ソース編集", run: () => settingsService.update({ viewMode: "write", editMode: "source" }) },
    { id: "split", label: "Split", shortcut: "Ctrl+2", run: () => a.setView("split") },
    { id: "read", label: "Read", shortcut: "Ctrl+3", run: () => a.setView("read") },
    { id: "settings", label: "設定", shortcut: "Ctrl+,", run: a.openSettings },
    { id: "find", label: "この文書内を検索", shortcut: "Ctrl+F", run: a.openFind },
    {
      id: "search-all",
      label: "ワークスペース内を検索",
      shortcut: "Ctrl+Shift+F",
      run: a.openSearchAll,
    },
    { id: "toc", label: "目次", run: a.openToc },
    ...(canFormatTable
      ? [
          {
            id: "format-table",
            label: "表を整形",
            run: () => {
              const view =
                settingsService.get().viewMode !== "read" && typeof a.editorView === "function"
                  ? a.editorView()
                  : null;
              if (!view) return;
              formatTableAt(view);
              view.focus();
            },
          },
        ]
      : []),
    { id: "reading-time", label: "文字数と読了時間", run: () => void showReadingTime(a) },
    { id: "export-pdf", label: "PDFを生成", run: () => void exportPdf(a) },
  ];
}

export function AppCommandPalette({ actions, documents, onOpenDocument, onClose }: Props) {
  return (
    <CommandPalette
      commands={appCommands(actions)}
      documents={documents}
      onOpenDocument={onOpenDocument}
      onClose={onClose}
    />
  );
}
