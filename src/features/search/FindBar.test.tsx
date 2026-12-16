// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { EditorView } from "@codemirror/view";
import { expect, it, vi } from "vitest";
import { FindBar } from "./FindBar";

it("大文字小文字の変換で長さが変わる文字の後でも、正しい位置を選択する", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  const view = new EditorView({ doc: "İ 日本語。" });
  try {
    act(() => root.render(<FindBar view={view} initialQuery="日本語" onClose={vi.fn()} />));
    const { from, to } = view.state.selection.main;
    expect(view.state.sliceDoc(from, to)).toBe("日本語");
  } finally {
    act(() => root.unmount());
    view.destroy();
    vi.unstubAllGlobals();
  }
});
