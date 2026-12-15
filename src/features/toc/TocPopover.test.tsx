// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { extractHeadings } from "@/domain/document/markdown";
import { TocPopover } from "./TocPopover";
import { useActiveHeading } from "./use-active-heading";

it("AC-F: Read のスクロール位置に合わせて現在地が変わる", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.useFakeTimers();
  const pane = document.body.appendChild(document.createElement("div"));
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const headings = extractHeadings("# A\n## B\n## C");
  const previewPane = { current: pane };
  const empty = { current: null };
  Object.defineProperties(pane, { scrollHeight: { value: 1500 }, clientHeight: { value: 500 } });
  headings.forEach(({ id }, index) => {
    const el = pane.appendChild(document.createElement("h2"));
    el.id = "user-content-" + id;
    el.getBoundingClientRect = () => new DOMRect(0, 100 + index * 550 - pane.scrollTop, 200, 30);
  });
  function Outline() {
    return useActiveHeading({
      headings,
      mode: "read",
      previewPane,
      editorPane: empty,
      editorView: empty,
    });
  }
  function scroll(top: number) {
    act(() => {
      pane.scrollTop = top;
      pane.dispatchEvent(new Event("scroll"));
      vi.advanceTimersByTime(20);
    });
  }
  try {
    act(() => root.render(<Outline />));
    expect(host.textContent).toBe("0");
    scroll(600);
    expect(host.textContent).toBe("1");
    scroll(1000);
    expect(host.textContent).toBe("2");
    scroll(0);
    expect(host.textContent).toBe("0");
  } finally {
    act(() => root.unmount());
    host.remove();
    pane.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("AC-F/M: 現在地から矢印キーで選び、Esc で目次ボタンに戻る", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const close = vi.fn();
  const select = vi.fn();
  const headings = extractHeadings("# 一\n## 二\n## 三");
  const key = (key: string) =>
    act(() => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    });
  try {
    act(() =>
      root.render(
        <div className="toc-control">
          <button aria-label="目次" />
          <TocPopover headings={headings} activeIndex={1} onSelect={select} onClose={close} />
        </div>,
      ),
    );
    const items = host.querySelectorAll<HTMLButtonElement>(".toc-item");
    expect(document.activeElement).toBe(items[1]);
    expect(items[1]!.getAttribute("aria-current")).toBe("location");
    key("ArrowDown");
    expect(document.activeElement).toBe(items[2]);
    key("Home");
    expect(document.activeElement).toBe(items[0]);
    key("End");
    (document.activeElement as HTMLButtonElement).click();
    expect(select).toHaveBeenCalledWith(headings[2], 2);
    key("Escape");
    expect(close).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(host.querySelector("button"));
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
