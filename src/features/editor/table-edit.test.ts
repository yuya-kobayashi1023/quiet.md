// @vitest-environment jsdom
import { history, undo, redo } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, expect, it, vi } from "vitest";
import { emptyTable, parseTable } from "@/domain/document/table";
import { liveMarkdown } from "./live-markdown";
import { applyTable, tableAt } from "./table-edit";

let view: EditorView;
const openTable = vi.fn();
function setup(doc: string) {
  view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc,
      extensions: [
        history(),
        markdown({ base: markdownLanguage }),
        liveMarkdown({ baseDir: "/notes", openDocument: vi.fn(), openTable }),
      ],
    }),
  });
  return view.contentDOM;
}
afterEach(() => {
  view.destroy();
  openTable.mockClear();
});

const source = "A | B\n:- | -:\nX | Y";

it("Live のセルを押すと表の範囲とセル番号を渡す。原文はまだ変更しない", () => {
  const el = setup("前文\n\n" + source + "\n\n後文");
  const doc = view.state.doc;
  el.querySelectorAll("td")[1]!.click();
  expect(openTable).toHaveBeenCalledWith(
    expect.objectContaining({
      view,
      doc,
      cell: { row: 1, column: 1 },
      range: { from: 4, to: 4 + source.length },
    }),
  );
  expect(view.state.doc).toBe(doc);
});

it("ヘッダー・区切り・データ行から同じ表を編集でき、表の外やコード内は対象外", () => {
  setup(source + "\n\n~~~\n" + source + "\n~~~");
  for (const pos of [0, 6, source.length]) {
    expect(tableAt(view.state, pos)).toEqual({ from: 0, to: source.length });
  }
  expect(tableAt(view.state, source.length + 1)).toBeUndefined();
  expect(tableAt(view.state, source.length + 6)).toBeUndefined();
});

it("挿入は1操作で取り消し・やり直しでき、行途中や選択中の文字を消さない", () => {
  setup("前文\n後文");
  const doc = view.state.doc;
  const data = emptyTable();
  data.rows[0]![0] = "見出し";
  expect(applyTable({ view, doc, pos: 1 }, data)).toBe(true);
  expect(view.state.doc.toString()).toMatch(/^前文\n\n\| 見出し .*\n.*\n.*\n.*\n\n後文$/);
  expect(undo(view)).toBe(true);
  expect(view.state.doc.toString()).toBe("前文\n後文");
  expect(redo(view)).toBe(true);
  expect(view.state.doc.toString()).toContain("見出し");
});

it("ダイアログを開いた後に本文が変わった場合は置き換えない", () => {
  setup(source);
  const target = { view, doc: view.state.doc, pos: 0, range: tableAt(view.state, 0) };
  view.dispatch({ changes: { from: 0, insert: "更新\n" } });
  expect(applyTable(target, emptyTable())).toBe(false);
  expect(view.state.doc.toString()).toBe("更新\n" + source);
});

it("末尾に改行のない表も適用直後は表の状態を保ち、余分な改行を付けない", () => {
  const el = setup(source);
  const data = parseTable(source)!;
  data.rows[1]![1] = "更新";
  const target = { view, doc: view.state.doc, pos: 0, range: tableAt(view.state, 0) };
  expect(applyTable(target, data)).toBe(true);
  expect(el.querySelectorAll("td")[1]!.textContent).toBe("更新");
  expect(view.state.doc.toString().endsWith("\n")).toBe(false);
  undo(view);
  expect(view.state.doc.toString()).toBe(source);
});
