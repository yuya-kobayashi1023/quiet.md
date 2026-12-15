// @vitest-environment jsdom
import { Compartment, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { undo, redo, undoDepth } from "@codemirror/commands";
import { afterEach, expect, it, vi } from "vitest";
import { coreExtensions } from "./extensions";
import { liveMarkdown } from "./live-markdown";

let view: EditorView;
const mode = new Compartment();
const live = () => liveMarkdown({ baseDir: "/notes", openDocument: vi.fn() });

function setup(doc: string) {
  view = new EditorView({
    state: EditorState.create({ doc, extensions: [coreExtensions(), mode.of(live())] }),
    parent: document.body,
  });
  return view.contentDOM;
}

afterEach(() => {
  view.destroy();
  vi.useRealTimers();
});

it("AC-D: 表示だけを切り替え、選択・履歴・原文を維持する", () => {
  const original = "## 見出し\n\n**太字** と ~~取消~~\n\n> 引用";
  const el = setup(original);
  expect(el.textContent).toBe("見出し太字 と 取消引用");
  const pos = original.indexOf("太字");
  view.dispatch({ selection: { anchor: pos, head: pos + 2 } });
  expect(el.textContent).toBe("見出し**太字** と ~~取消~~引用");
  expect(view.state.doc.toString()).toBe(original);
  expect(undoDepth(view.state)).toBe(0);
  view.dispatch(view.state.replaceSelection("強調"));
  const selection = view.state.selection;
  view.dispatch({ effects: mode.reconfigure([]) });
  expect(el.textContent).toContain("## 見出し**強調**");
  view.dispatch({ effects: mode.reconfigure(live()) });
  expect(view.state.selection.eq(selection)).toBe(true);
  expect(undo(view)).toBe(true);
  expect(view.state.doc.toString()).toBe(original);
  expect(redo(view)).toBe(true);
  expect(view.state.doc.toString()).toBe(original.replace("太字", "強調"));
});

it("AC-D: タスクのチェックは移動後も正しい行の1文字だけを変更し、Undoできる", () => {
  const el = setup("- [x] 先頭\n- [ ] 次");
  view.dispatch({ changes: { from: 0, insert: "段落\n\n" } });
  el.querySelectorAll<HTMLInputElement>(".live-task")[1]!.click();
  expect(view.state.doc.toString()).toBe("段落\n\n- [x] 先頭\n- [x] 次");
  undo(view);
  expect(view.state.doc.toString()).toBe("段落\n\n- [x] 先頭\n- [ ] 次");
});

it("AC-D: コードと表はクリックで該当箇所の原文へ戻り、コード内の記号は隠さない", () => {
  vi.useFakeTimers();
  const doc = "~~~text\n## 原文\n~~~\n\n|a|b|\n|---|---|\n|1|2|";
  const el = setup(doc);
  expect(el.querySelector("pre")?.textContent).toContain("## 原文");
  el.querySelectorAll("td")[1]!.click();
  vi.advanceTimersByTime(12); // CodeMirror はフォーカスの変更を次のタイマーで伝える。
  expect(view.state.selection.main.head).toBe(doc.indexOf("2"));
  expect(el.textContent).toContain("|1|2|");
  expect(view.state.doc.toString()).toBe(doc);
});

it("AC-E: 画像は Preview と同じ制約で表示し、外部の画像は読まない", () => {
  const doc = "![湖](assets/lake.png)\n\n![外部](https://example.org/x)\n\n<script>alert(1)</script>";
  const el = setup(doc);
  expect(el.querySelector('img[alt="湖"]')?.getAttribute("src")).toBe("/notes/assets/lake.png");
  expect(el.querySelector('img[alt="外部"]')?.hasAttribute("src")).toBe(false);
  expect(el.querySelector("script")).toBeNull();
  expect(view.state.doc.toString()).toBe(doc);
});

it("文書内検索で隠れた URL を選択すると該当段落だけを展開する", () => {
  const doc = "[ノート](a.md)\n\n[別](b.md)";
  const el = setup(doc);
  expect(el.textContent).toBe("ノート別");
  const anchor = doc.indexOf("a.md");
  view.dispatch({ selection: { anchor, head: anchor + 4 } });
  expect(el.textContent).toBe("[ノート](a.md)別");
});

it("入力途中のラベルが空のリンクを壊さず表示する", () => {
  const el = setup("[](draft.md)\n\n[]()");
  expect(el.textContent).toBe("[](draft.md)[]()");
});
