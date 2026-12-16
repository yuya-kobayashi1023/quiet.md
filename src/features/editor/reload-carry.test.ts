// @vitest-environment jsdom

/**
 * 外部変更の読み直しで Editor を作り直したときの位置の引き継ぎ（ADR-033）。
 *
 * App と同じ順で、古い Editor から写し取り → 破棄 → 新しい本文で作り直し → 戻す。
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { coreExtensions } from "./extensions";
import { applyReloadCarry, captureReloadCarry } from "./reload-carry";

const views: EditorView[] = [];

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  vi.unstubAllGlobals();
});

function editor(doc: string, onChange?: (text: string) => void, selection?: EditorSelection) {
  const view = new EditorView({
    state: EditorState.create({
      doc,
      selection,
      extensions: [
        ...coreExtensions(),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) onChange?.(update.state.doc.toString());
        }),
      ],
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

/** 古い Editor を破棄して新しい本文の Editor を作り、位置を引き継ぐ。 */
function reload(
  old: EditorView,
  next: string,
  onChange: (text: string) => void,
  scroller: HTMLElement | null = null,
) {
  const carry = captureReloadCarry(old, { path: "/notes/a.md", loadId: 2, scrollTop: 240 });
  old.destroy();
  const fresh = editor(next, onChange);
  applyReloadCarry(fresh, carry, scroller);
  return fresh;
}

describe("reload-carry", () => {
  it("読み直した本文の同じ文字の上へカーソルを戻す", () => {
    const before = "# Note\n\nfirst line\n";
    const old = editor(before, undefined, EditorSelection.single(before.indexOf("line")));
    const fresh = reload(old, "# Note\n\nadded above\nfirst line\n", () => {});
    const head = fresh.state.selection.main.head;
    expect(fresh.state.sliceDoc(head, head + 4)).toBe("line");
  });

  it("選択範囲と向きを保つ", () => {
    const before = "alpha beta gamma";
    const from = before.indexOf("beta");
    const old = editor(before, undefined, EditorSelection.single(from + 4, from));
    const fresh = reload(old, "zero alpha beta gamma", () => {});
    const { anchor, head, from: a, to: b } = fresh.state.selection.main;
    expect(fresh.state.sliceDoc(a, b)).toBe("beta");
    expect(anchor).toBeGreaterThan(head);
  });

  it("本文が短くなって位置がはみ出すときは文末へ丸める", () => {
    const before = "line 1\nline 2\nline 3";
    const old = editor(before, undefined, EditorSelection.single(before.length));
    const fresh = reload(old, "line 1", () => {});
    expect(fresh.state.selection.main.head).toBe("line 1".length);
  });

  it("位置を戻しても本文の変更として扱わず、次の入力は読み直した本文に足される", () => {
    const before = "# Note\n\nfirst line\n";
    const old = editor(before, undefined, EditorSelection.single(before.length));
    const onChange = vi.fn();
    const fresh = reload(old, "# Note\n\nchanged outside\n", onChange);
    // 位置の引き継ぎだけでは保存の対象にならない（dirty にならない）。
    expect(onChange).not.toHaveBeenCalled();

    const at = fresh.state.selection.main.head;
    fresh.dispatch({ changes: { from: at, insert: "mine" }, userEvent: "input.type" });
    expect(onChange).toHaveBeenLastCalledWith("# Note\n\nchanged outside\nmine");
  });

  it("pane の scroll を入れ直し、フォーカスしていたならフォーカスも戻す", () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
    const scroller = document.createElement("div");
    const old = editor("text");
    old.focus();
    expect(old.hasFocus).toBe(true);

    const fresh = reload(old, "text changed", () => {}, scroller);
    expect(scroller.scrollTop).toBe(240);
    expect(fresh.hasFocus).toBe(true);

    // CodeMirror の初回計測で動いても、次の frame で戻す。
    scroller.scrollTop = 0;
    for (const cb of frames) cb(0);
    expect(scroller.scrollTop).toBe(240);
  });
});
