// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSyncScroll } from "./use-sync-scroll";

describe("useSyncScroll", () => {
  let host: HTMLDivElement;
  let root: Root | null = null;
  let rafQueue: FrameRequestCallback[];
  let resizeCallback: (() => void) | null;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.useFakeTimers();
    rafQueue = [];
    resizeCallback = null;
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: () => void) {
          resizeCallback = cb;
        }
        observe() {}
        disconnect() {}
      },
    );
    host = document.createElement("div");
    document.body.appendChild(host);
  });

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    host.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function flushRaf() {
    const pending = rafQueue.splice(0);
    for (const cb of pending) cb(0);
  }

  function setup() {
    const editorPane = document.createElement("div");
    const previewPane = document.createElement("div");
    const contentDOM = document.createElement("div");
    editorPane.appendChild(contentDOM);
    host.append(editorPane, previewPane);

    let lineCount = 10;
    let previewScrollHeight = 1000;
    Object.defineProperties(editorPane, {
      scrollHeight: { get: () => lineCount * 100, configurable: true },
      clientHeight: { value: 400, configurable: true },
    });
    Object.defineProperties(previewPane, {
      scrollHeight: { get: () => previewScrollHeight, configurable: true },
      clientHeight: { value: 400, configurable: true },
    });
    editorPane.getBoundingClientRect = () => new DOMRect(0, 0, 400, 400);
    previewPane.getBoundingClientRect = () => new DOMRect(0, 0, 400, 400);
    contentDOM.getBoundingClientRect = () =>
      new DOMRect(0, -editorPane.scrollTop, 400, lineCount * 100);

    const addPreviewBlock = (line: number, top: number) => {
      const p = document.createElement("p");
      p.dataset.sourceLine = String(line);
      p.getBoundingClientRect = () =>
        new DOMRect(0, top - previewPane.scrollTop, 400, 100);
      previewPane.appendChild(p);
    };
    for (let i = 1; i <= 10; i++) {
      addPreviewBlock(i, (i - 1) * 100);
    }

    const fakeView = {
      contentDOM,
      state: {
        doc: {
          get lines() {
            return lineCount;
          },
          line(n: number) {
            return { from: n };
          },
        },
      },
      lineBlockAt(from: number) {
        return { top: (from - 1) * 100, bottom: from * 100 };
      },
    } as unknown as EditorView;

    function Harness() {
      useSyncScroll({
        editorPane: { current: editorPane },
        previewPane: { current: previewPane },
        editorView: { current: fakeView },
        enabled: true,
        revision: "1:/notes/doc.md",
      });
      return null;
    }

    root = createRoot(host);
    act(() => {
      root!.render(<Harness />);
    });

    return {
      editorPane,
      previewPane,
      addPreviewBlock,
      setLineCount: (n: number) => {
        lineCount = n;
      },
      setPreviewScrollHeight: (n: number) => {
        previewScrollHeight = n;
      },
    };
  }

  it("追記後の再計測でも追加スクロールなしで Preview が Editor に同期される", async () => {
    const {
      editorPane,
      previewPane,
      addPreviewBlock,
      setLineCount,
      setPreviewScrollHeight,
    } = setup();

    // 1. Editor 末尾へ追記してスクロール（この時点では Preview はデバウンス待ちでまだ 10 行）。
    setLineCount(20);
    editorPane.scrollTop = 1400;
    editorPane.dispatchEvent(new Event("scroll"));
    flushRaf();
    // 旧 Preview は max scroll = 600 なので 600 で止まっている。
    expect(previewPane.scrollTop).toBe(600);

    // ロック解除後（デバウンス 150ms〜450ms 後）に Preview に追記分が反映される。
    vi.advanceTimersByTime(200);
    setPreviewScrollHeight(2000);
    for (let i = 11; i <= 20; i++) {
      addPreviewBlock(i, (i - 1) * 100);
    }
    // MutationObserver / ResizeObserver の通知を流して再計測させる。
    await Promise.resolve();
    resizeCallback?.();
    flushRaf();

    // 1px も追加スクロールしなくても、再計測後に Preview が Editor の位置（1400）へ追従する。
    expect(previewPane.scrollTop).toBe(1400);
  });
  it("エディタにフォーカスを置いたままプレビューをホイールで動かした後に画像が読み込まれても、プレビューをエディタ側へ引き戻さない", () => {
    const { editorPane, previewPane } = setup();
    const contentDOM = editorPane.firstElementChild as HTMLElement;
    vi.spyOn(document, "activeElement", "get").mockReturnValue(contentDOM);
    expect(editorPane.contains(document.activeElement)).toBe(true);

    // フォーカスはエディタのまま、プレビューをホイールでスクロールする。
    previewPane.scrollTop = 500;
    previewPane.dispatchEvent(new Event("scroll"));
    flushRaf();
    expect(editorPane.scrollTop).toBe(500);

    // ロック解除後、ユーザーがプレビューをさらに動かしたところで画像が読み込まれる。
    vi.advanceTimersByTime(1000);
    editorPane.scrollTop = 100;
    const img = document.createElement("img");
    previewPane.appendChild(img);
    img.dispatchEvent(new Event("load"));
    flushRaf();

    // 基準は最後にスクロールしたプレビュー側。エディタが追従し、プレビューは動かない。
    expect(previewPane.scrollTop).toBe(500);
    expect(editorPane.scrollTop).toBe(500);
  });
});
