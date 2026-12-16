// @vitest-environment jsdom

/**
 * フォーカスモードとタイプライターモード（ADR-034）を実際の CodeMirror 上で確かめる。
 *
 * 薄める行の選び方は `domain/document/focus-mode.test.ts`。ここは IME の変換中の扱いと、
 * 予約した処理が取り消し・文書の切り替えのあとに走らないことを見る。
 */

import { afterEach, describe, expect, it } from "vitest";
import { EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { EditorView, runScopeHandlers } from "@codemirror/view";
import { coreExtensions } from "./extensions";
import { FOCUS_DIM_CLASS, focusMode } from "./focus-mode";
import { shouldCenter, typewriter, typewriterCentered } from "./typewriter";
import type { Schedule } from "./schedule";

/** 手で進める scheduler。予約と取り消しを数える。 */
function manualSchedule() {
  const queue = new Set<() => void>();
  const schedule: Schedule = (run) => {
    queue.add(run);
    return () => queue.delete(run);
  };
  return {
    schedule,
    get pending() {
      return queue.size;
    },
    flush() {
      const runs = [...queue];
      queue.clear();
      for (const run of runs) run();
    },
  };
}

const SOURCE = "一つ目の段落\n\n二つ目の段落\n\n三つ目の段落";

let view: EditorView | null = null;
let centered = 0;

afterEach(() => {
  view?.destroy();
  view = null;
  centered = 0;
});

function editor(extensions: Extension, cursor = 0): EditorView {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  view = new EditorView({
    state: EditorState.create({
      doc: SOURCE,
      selection: EditorSelection.single(cursor),
      extensions: [
        ...coreExtensions(),
        extensions,
        EditorView.updateListener.of((update) => {
          for (const tr of update.transactions) if (tr.annotation(typewriterCentered)) centered++;
        }),
      ],
    }),
    parent,
  });
  return view;
}

function dimmedTexts(v: EditorView): string[] {
  return [...v.contentDOM.querySelectorAll(`.cm-line.${FOCUS_DIM_CLASS}`)].map(
    (line) => line.textContent ?? "",
  );
}

function compose(v: EditorView, type: "compositionstart" | "compositionend") {
  v.contentDOM.dispatchEvent(new CompositionEvent(type, { data: "" }));
}

describe("フォーカスモード（AC-Q-4 / AC-Q-8 / AC-Q-14）", () => {
  it("カーソルの段落以外を薄め、カーソルを移すと追従する。文書は変えない", () => {
    const v = editor(focusMode(manualSchedule().schedule));
    expect(dimmedTexts(v)).toEqual(["", "二つ目の段落", "", "三つ目の段落"]);
    v.dispatch({ selection: { anchor: SOURCE.indexOf("三つ目") }, userEvent: "select" });
    expect(dimmedTexts(v)).toEqual(["一つ目の段落", "", "二つ目の段落", ""]);
    expect(v.state.doc.toString()).toBe(SOURCE);
  });

  it("IME の変換中は薄める範囲を作り直さず、確定のあとに 1 回だけ反映する", () => {
    const timer = manualSchedule();
    const v = editor(focusMode(timer.schedule));
    compose(v, "compositionstart");
    v.dispatch({ selection: { anchor: SOURCE.indexOf("三つ目") }, userEvent: "input.type.compose" });
    expect(dimmedTexts(v)).toEqual(["", "二つ目の段落", "", "三つ目の段落"]);

    compose(v, "compositionend");
    expect(timer.pending).toBe(1);
    timer.flush();
    expect(dimmedTexts(v)).toEqual(["一つ目の段落", "", "二つ目の段落", ""]);
  });

  it("文書を切り替えて Editor を破棄したら、確定後の作り直しの予約を捨てる", () => {
    const timer = manualSchedule();
    const v = editor(focusMode(timer.schedule));
    compose(v, "compositionstart");
    compose(v, "compositionend");
    expect(timer.pending).toBe(1);
    v.destroy();
    view = null;
    expect(timer.pending).toBe(0);
  });

  it("確定直後に読み込まれる変更（取り消しの削除など）では、予約が走るまで寄せない", () => {
    const timer = manualSchedule();
    const v = editor(typewriter(timer.schedule));
    compose(v, "compositionstart");
    v.dispatch({ changes: { from: 0, insert: "か" }, userEvent: "input.type.compose" });
    compose(v, "compositionend");
    v.dispatch({ changes: { from: 0, to: 1 }, userEvent: "delete" });
    expect(centered).toBe(0);
    timer.flush();
    expect(centered).toBe(0);
    v.dispatch({ changes: { from: 0, insert: "a" }, userEvent: "input.type" });
    expect(centered).toBe(1);
  });
});

describe("タイプライターモード（AC-Q-7 / AC-Q-8）", () => {
  it("キーボードの入力と移動では寄せ、クリック・変換中・プログラムからの移動では寄せない", () => {
    const v = editor(typewriter(manualSchedule().schedule));
    const at = SOURCE.indexOf("二つ目");
    const cases: [string | undefined, boolean][] = [
      ["input.type", true],
      ["delete.backward", true],
      ["select", true],
      ["undo", true],
      ["select.pointer", false],
      ["input.type.compose", false],
      [undefined, false],
    ];
    for (const [userEvent, expected] of cases) {
      const tr = v.state.update({ selection: { anchor: at }, userEvent });
      expect(shouldCenter(tr), String(userEvent)).toBe(expected);
    }
    v.dispatch({ changes: { from: 0, insert: "あ" }, userEvent: "input.type" });
    expect(centered).toBe(1);
    v.dispatch({ selection: { anchor: 3 }, userEvent: "select.pointer" });
    expect(centered).toBe(1);
  });

  it("変換を確定したら、確定のあとに 1 回だけ寄せる", () => {
    const timer = manualSchedule();
    const v = editor(typewriter(timer.schedule));
    compose(v, "compositionstart");
    v.dispatch({ changes: { from: 0, insert: "漢字" }, userEvent: "input.type.compose" });
    expect(centered).toBe(0);
    compose(v, "compositionend");
    expect(centered).toBe(0);
    timer.flush();
    expect(centered).toBe(1);
  });

  it("変換を取り消した（文書が変換前と同じ）なら寄せない", () => {
    const timer = manualSchedule();
    const v = editor(typewriter(timer.schedule));
    compose(v, "compositionstart");
    v.dispatch({ changes: { from: 0, insert: "か" }, userEvent: "input.type.compose" });
    v.dispatch({ changes: { from: 0, to: 1 }, userEvent: "input.type.compose" });
    compose(v, "compositionend");
    timer.flush();
    expect(centered).toBe(0);
  });

  it("文書を切り替えて Editor を破棄したら、寄せる予約を捨てる", () => {
    const timer = manualSchedule();
    const v = editor(typewriter(timer.schedule));
    compose(v, "compositionstart");
    v.dispatch({ changes: { from: 0, insert: "漢字" }, userEvent: "input.type.compose" });
    compose(v, "compositionend");
    expect(timer.pending).toBe(1);
    v.destroy();
    view = null;
    expect(timer.pending).toBe(0);
  });

  it("次の変換を始めたら、前の確定の予約を捨てる", () => {
    const timer = manualSchedule();
    const v = editor(typewriter(timer.schedule));
    compose(v, "compositionstart");
    v.dispatch({ changes: { from: 0, insert: "漢字" }, userEvent: "input.type.compose" });
    compose(v, "compositionend");
    compose(v, "compositionstart");
    expect(timer.pending).toBe(0);
  });
});

describe("切り替えのキーを Editor のキーマップが使っていない（ADR-034 §4 の衝突確認）", () => {
  it.each([
    ["F8", { key: "F8", keyCode: 119 }],
    ["F9", { key: "F9", keyCode: 120 }],
    ["Ctrl+Shift+.", { key: ">", code: "Period", keyCode: 190, ctrlKey: true, shiftKey: true }],
  ])("%s は CodeMirror のコマンドに当たらない", (_name, init) => {
    const v = editor([]);
    const event = new KeyboardEvent("keydown", init);
    expect(runScopeHandlers(v, event, "editor")).toBe(false);
  });

  it("確認の方法が効いている（使っているキーなら true になる）", () => {
    const v = editor([]);
    const event = new KeyboardEvent("keydown", { key: "Enter", keyCode: 13, ctrlKey: true });
    expect(runScopeHandlers(v, event, "editor")).toBe(true);
  });
});
