/**
 * 起動直後には要らない、ときどき使う編集の操作（docs/knowledge/lazy-loading-entry-budget.md）。
 *
 * - 貼り付けた画像の保存（AUTO-050）
 * - Preview のチェックボックスから本文の `[ ]` を反転（AC 済みの既存挙動）
 * - TOC の見出しへ移動
 * - Search All の結果の位置を選択
 * - 本文の相対リンクの行き先
 *
 * どれも「押した・貼った」後に呼ばれ、もともと非同期で済む。App は呼ぶときに読み込む。
 */

import { EditorSelection } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { NativeError } from "@/domain/document/errors";
import { detectFrontmatter } from "@/domain/document/frontmatter-slice";
import { pastedImageFilename } from "@/domain/document/pasted-image";
import { toggleTaskLine } from "@/domain/document/task-list";
import { documentService } from "@/services/document-service";
import { filenameWithExtension } from "@/domain/document/types";
import { workspaceService } from "@/services/workspace-service";
import { HEADING_ID_PREFIX } from "@/domain/document/types";
import type { SearchHit } from "@/features/search/SearchAllPanel";
import { HEADING_MARGIN } from "@/features/toc/use-active-heading";
import * as deferredNative from "@/services/native-bridge/deferred";
import type { ViewMode } from "@/services/settings-service";
import type { ShowToast } from "@/ui/components/Banner";

export { relativeNoteTarget } from "@/domain/document/note-path";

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

/** エディタへ貼り付けた画像を保存し、Markdown に書く相対パスを返す（AUTO-050）。 */
export async function savePastedImage(
  notePath: string,
  file: File,
  showToast: ShowToast,
): Promise<string | null> {
  const filename = pastedImageFilename(new Date(), file.type);
  if (!filename) return null;
  try {
    const saved = await deferredNative.savePastedImage(notePath, filename, await fileToBase64(file));
    return saved.relativePath;
  } catch (error) {
    showToast({
      urgency: "action_required",
      message: error instanceof NativeError ? error.message : "画像を保存できません",
    });
    return null;
  }
}

/**
 * Preview のチェックボックスから本文の `[ ]` を反転させる。
 *
 * Preview は Editor と同じ本文（Front Matter を除いた文字列）を描画しているので、
 * 行番号はそのまま Editor の行に対応する。エディタの view に dispatch することで、
 * 通常の入力と同じ経路（updateListener → documentService.edit）を通り、Undo も効く。
 */
export function toggleTaskInEditor(view: EditorView, line: number, expectedBody?: string): void {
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
}

/** `target` の上端が pane の上端から `margin` px 下に来る scrollTop。 */
function scrollTopFor(pane: HTMLElement, target: HTMLElement, margin: number): number {
  return (
    pane.scrollTop + target.getBoundingClientRect().top - pane.getBoundingClientRect().top - margin
  );
}

/** TOC で選んだ見出しへ移る。Editor と Preview のうち見えている方を動かす。 */
export function goToHeading(
  heading: { offset: number; id: string },
  mode: ViewMode,
  view: EditorView | null,
  previewPane: HTMLElement | null,
): void {
  const behavior =
    mode === "read" && !window.matchMedia("(prefers-reduced-motion: reduce)").matches
      ? "smooth"
      : "instant";
  if (mode !== "read" && view) {
    const line = view.state.doc.lineAt(Math.min(heading.offset, view.state.doc.length));
    // 画面外の行は DOM がまだない。描画後の実測とスクロールを CodeMirror に任せる。
    view.dispatch({
      selection: { anchor: line.from },
      effects: EditorView.scrollIntoView(line.from, { y: "start", yMargin: HEADING_MARGIN }),
    });
    view.focus();
  }
  if (mode !== "write") {
    const target = document.getElementById(`${HEADING_ID_PREFIX}${heading.id}`);
    if (target && previewPane) {
      previewPane.scrollTo({ top: scrollTopFor(previewPane, target, HEADING_MARGIN), behavior });
    }
  }
}

/** Search All の結果の位置を選択して中央へ出す（ADR-011）。 */
export function selectSearchHit(view: EditorView, fileText: string, hit: SearchHit): void {
  // 検索結果の行番号はファイル先頭からの通し番号。
  // Editor が持つのは本文だけなので、Front Matter の行数を引く（ADR-002）。
  const prefix = fileText.slice(0, detectFrontmatter(fileText).bodyOffset);
  const frontmatterLines = prefix === "" ? 0 : prefix.split("\n").length - 1;
  const target = Math.min(Math.max(1, hit.line - frontmatterLines), view.state.doc.lines);

  const line = view.state.doc.line(target);
  const from = Math.min(line.from + hit.column - 1, line.to);
  const to = Math.min(from + hit.length, line.to);

  view.dispatch({
    selection: EditorSelection.single(from, to),
    effects: EditorView.scrollIntoView(from, { y: "center" }),
  });
  view.focus();
}

/** Preview で、本文の `line` 行目以前に始まる最後の要素（ADR-012 の data-source-line）。 */
export function previewElementAtLine(pane: HTMLElement, line: number): HTMLElement | null {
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

/** Read モードで Preview を指定行までスクロールする。対象要素があれば true。 */
export function scrollPreviewToLine(pane: HTMLElement, line: number, margin = 40): boolean {
  const target = previewElementAtLine(pane, line);
  if (!target) return false;
  pane.scrollTo({ top: scrollTopFor(pane, target, margin) });
  return true;
}

/** タイトル欄の確定による Rename。エラー時は表示用メッセージを返す。 */
export async function commitTitleRename(
  nextTitle: string,
  currentFilename: string,
): Promise<string | null> {
  try {
    if (!(await documentService.rename(filenameWithExtension(nextTitle, currentFilename)))) {
      return null;
    }
    await Promise.all([workspaceService.refresh(), workspaceService.reloadMetadata()]);
    workspaceService.setActive(documentService.session?.path ?? null);
    return null;
  } catch (error) {
    return error instanceof NativeError ? error.message : "名前を変更できません";
  }
}
