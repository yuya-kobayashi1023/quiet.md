import { isolateHistory } from "@codemirror/commands";
import { syntaxTree } from "@codemirror/language";
import { StateEffect, type EditorState, type Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { Span } from "@/domain/document/live-markdown";
import { formatTable, insertTable, type TableData, type Cell } from "@/domain/document/table";
import {
  canFormatTableSource,
  findTopLevelGfmTableRange,
  formatTableSource,
  isAsciiBlankLine,
  isPotentialGfmDelimiterLine,
} from "@/domain/document/table-format";

export interface TableTarget {
  view: EditorView;
  doc: Text;
  range?: Span;
  cell?: Cell;
  pos: number;
}

export type OpenTable = (target: TableTarget) => void;

// 末尾に改行がない表でも、確定直後は原文を開かず完成した表を見せる。
export const showTableResult = StateEffect.define<null>();

export function tableAt(state: EditorState, pos: number): Span | undefined {
  const line = state.doc.lineAt(pos);
  const tree = syntaxTree(state);
  for (let node = tree.resolve(line.to, -1); node.parent; node = node.parent) {
    if (node.name === "Table" && node.parent.name === "Document") {
      return { from: node.from, to: node.to };
    }
  }
  return undefined;
}

/** ダイアログを開いてから再読込された場合、古い範囲を新しい本文に適用しない。 */
export function applyTable(target: TableTarget, data: TableData): boolean {
  const { view, doc, range, pos } = target;
  if (view.state.doc !== doc || view.state.readOnly || !view.dom.isConnected) return false;
  const source = formatTable(data);
  const edit = range
    ? { ...range, insert: source, anchor: range.from + source.length + (range.to < doc.length ? 1 : 0) }
    : insertTable(doc.toString(), pos, source);
  view.dispatch({
    changes: { from: edit.from, to: edit.to, insert: edit.insert },
    selection: { anchor: edit.anchor },
    effects: range?.to === doc.length ? showTableResult.of(null) : [],
    scrollIntoView: true,
    annotations: isolateHistory.of("full"),
    userEvent: "input.table",
  });
  return true;
}

/** IME 開始直後（compositionStarted のみ true）を含め、変換中かを判定する。 */
export function isEditorComposing(view: EditorView): boolean {
  return view.composing || view.compositionStarted;
}

/** 文書全体を文字列化する前に、カーソル周辺の連続非空行に GFM 表区切り行があるか確認する。 */
function hasNearbyGfmDelimiterInDoc(doc: Text, pos: number): boolean {
  if (doc.length === 0 || pos < 0 || pos > doc.length) return false;
  const cur = doc.lineAt(pos);
  if (isAsciiBlankLine(cur.text)) return false;
  if (isPotentialGfmDelimiterLine(cur.text)) return true;
  if (cur.number < doc.lines && isPotentialGfmDelimiterLine(doc.line(cur.number + 1).text)) {
    return true;
  }
  for (let n = cur.number - 1; n >= 1; n--) {
    const text = doc.line(n).text;
    if (isAsciiBlankLine(text)) break;
    if (isPotentialGfmDelimiterLine(text)) return true;
  }
  return false;
}

/** 指定位置が安全に桁揃え整形できるトップレベルの GFM 表の中にあるか判定する（IDEA-019）。 */
export function canFormatTableAt(view: EditorView, pos?: number): boolean {
  if (view.state.readOnly || isEditorComposing(view) || !view.dom.isConnected) return false;
  const targetPos = pos ?? view.state.selection.main.head;
  if (!hasNearbyGfmDelimiterInDoc(view.state.doc, targetPos)) return false;
  const doc = view.state.doc.toString();
  const range = findTopLevelGfmTableRange(doc, targetPos);
  if (!range) return false;
  return canFormatTableSource(doc.slice(range.from, range.to));
}

/**
 * カーソル位置（または指定位置）の GFM 表だけを桁揃え整形する（IDEA-019）。
 * すでに揃っている場合や readOnly / IME 変換中 / 非対応の表では変更せず false を返す。
 */
export function formatTableAt(view: EditorView, pos?: number): boolean {
  if (view.state.readOnly || isEditorComposing(view) || !view.dom.isConnected) return false;
  const targetPos = pos ?? view.state.selection.main.head;
  if (!hasNearbyGfmDelimiterInDoc(view.state.doc, targetPos)) return false;
  const doc = view.state.doc.toString();
  const range = findTopLevelGfmTableRange(doc, targetPos);
  if (!range) return false;
  const original = doc.slice(range.from, range.to);
  const formatted = formatTableSource(original);
  if (formatted === null || formatted === original) return false;

  // 整形前と同じ行番号・近い列へカーソルを保ち、表の末尾へ飛ばないようにする。
  const startLine = view.state.doc.lineAt(range.from);
  const clampedPos = Math.min(range.to, Math.max(range.from, targetPos));
  const curLine = view.state.doc.lineAt(clampedPos);
  const relLine = curLine.number - startLine.number;
  const relCol = clampedPos - curLine.from;
  const nextLines = formatted.split("\n");
  const targetLineIndex = Math.min(relLine, nextLines.length - 1);
  let nextOffset = 0;
  for (let i = 0; i < targetLineIndex; i++) {
    nextOffset += nextLines[i]!.length + 1;
  }
  nextOffset += Math.min(relCol, nextLines[targetLineIndex]!.length);

  view.dispatch({
    changes: { from: range.from, to: range.to, insert: formatted },
    selection: { anchor: range.from + nextOffset },
    scrollIntoView: true,
    annotations: isolateHistory.of("full"),
    userEvent: "input.format",
  });
  return true;
}
