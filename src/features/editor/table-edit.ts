import { isolateHistory } from "@codemirror/commands";
import { syntaxTree } from "@codemirror/language";
import { StateEffect, type EditorState, type Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { Span } from "@/domain/document/live-markdown";
import { formatTable, insertTable, type TableData, type Cell } from "@/domain/document/table";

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
