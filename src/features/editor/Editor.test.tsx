// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { EditorView } from "@codemirror/view";
import { expect, it, vi } from "vitest";
import { Editor } from "./Editor";

it("AC-K: 同じファイルの再読込を編集欄にも反映し、選択を保ち変更通知を返さない", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  const onChange = vi.fn();
  let view!: EditorView;
  const render = (text: string, reload: number) =>
    act(() => {
      root.render(
        <Editor
          reload={reload}
          documentKey="a"
          initialText={text}
          fontSize={14}
          tabWidth={2}
          lineWrap
          spellCheck={false}
          halfWidthAscii={false}
          halfWidthSeparators={false}
          onChange={onChange}
          onCursorChange={() => {}}
          onReady={(v) => {
            view = v;
          }}
        />,
      );
    });
  try {
    render("abc def", 0);
    const first = view;
    view.dispatch({ selection: { anchor: 4, head: 7 } });
    render("abc xy", 1);
    expect(view.state.doc.toString()).toBe("abc xy");
    expect(view).toBe(first);
    expect(view.state.selection.main).toMatchObject({ anchor: 4, head: 6 });
    expect(onChange).not.toHaveBeenCalled();
    view.dispatch({ changes: { from: 6, insert: "z" } });
    expect(onChange).toHaveBeenCalledWith("abc xyz");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
