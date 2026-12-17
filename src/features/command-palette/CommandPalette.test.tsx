// @vitest-environment jsdom
import { act, Profiler } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { CommandPalette } from "./CommandPalette";

it("AC-C-27: 候補を絞った最初の描画から Enter で先頭のコマンドを実行できる", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const commands = [
    { id: "new", label: "新規ノート", run: vi.fn() },
    { id: "reading", label: "文字数と読了時間", run: vi.fn() },
  ];
  const key = (key: string) =>
    host.querySelector("input")!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  // act が useEffect まで処理し終える前、絞り込み結果が初めて表示された時点で Enter。
  let pressed = false;
  function onRender() {
    const rows = host.querySelectorAll<HTMLElement>('[role="option"]');
    // jsdom には scrollIntoView がない。
    for (const row of rows) row.scrollIntoView = vi.fn();
    if (rows.length === 1 && !pressed) {
      pressed = true;
      key("Enter");
    }
  }
  try {
    act(() => {
      root.render(
        <Profiler id="palette" onRender={onRender}>
          <CommandPalette commands={commands} documents={[]} onOpenDocument={vi.fn()} onClose={vi.fn()} />
        </Profiler>,
      );
    });
    act(() => {
      key("ArrowDown");
    });
    const input = host.querySelector("input")!;
    act(() => {
      input.setRangeText("文字数と読了時間");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(pressed).toBe(true);
    expect(commands[1]!.run).toHaveBeenCalledTimes(1);
    expect(commands[0]!.run).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
