/**
 * フォーカスモード（ADR-034）の純粋ロジック。
 *
 * 薄めない範囲は Live の「編集中の段落」と同じ単位（`editingRanges`）。
 * 段落・リスト項目の段落・コードブロック・表・Setext 見出しはまとめて、それ以外は 1 行を単位にする。
 * 複数の選択・カーソルがあれば、そのすべてを明るく残す。選択範囲は単位ごと必ず明るい側に入る。
 */

import type { Tree } from "@lezer/common";
import { editingRanges, type Span } from "./live-markdown";

export interface FocusDoc {
  lineAt(pos: number): { from: number; to: number; number: number };
  line(n: number): { from: number; to: number };
}

/** カーソル・選択が含まれる単位（明るく残す範囲）。 */
export function focusedRanges(tree: Tree, doc: FocusDoc, selections: readonly Span[]): Span[] {
  return editingRanges(tree, doc, selections);
}

/**
 * `area` の中で薄める行の先頭位置。昇順。
 *
 * 表示範囲（viewport）だけを渡せば、長い文書でも見えている行しか数えない。
 */
export function dimmedLineStarts(
  tree: Tree,
  doc: FocusDoc,
  selections: readonly Span[],
  area: Span,
): number[] {
  const focused = focusedRanges(tree, doc, selections);
  const starts: number[] = [];
  const last = doc.lineAt(area.to).number;
  for (let n = doc.lineAt(area.from).number; n <= last; n++) {
    const line = doc.line(n);
    if (!focused.some((r) => r.from <= line.to && line.from <= r.to)) starts.push(line.from);
  }
  return starts;
}
