// @vitest-environment jsdom
import { act, Suspense, useEffect, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { preloadable, preloadWhenIdle } from "./preloadable";

/** 開いたら入力欄へフォーカスを置く画面（コマンドパレットと同じ形）。 */
function Field({ label }: { label: string }) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => ref.current?.focus(), []);
  return <input ref={ref} aria-label={label} />;
}

describe("preloadable", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it("先読み済みなら、開いたのと同じ描画で入力欄がフォーカスを取る（打った文字を本文へ漏らさない）", async () => {
    const Deferred = preloadable(async () => Field);
    await Deferred.preload();

    act(() =>
      root.render(
        <Suspense fallback={<p>loading</p>}>
          <Deferred label="検索" />
        </Suspense>,
      ),
    );

    expect(host.textContent).not.toContain("loading");
    expect(document.activeElement?.getAttribute("aria-label")).toBe("検索");
  });

  it("先読み前に開いたときは Suspense で待ち、読み込めたら出す", async () => {
    let resolve!: (component: typeof Field) => void;
    const Deferred = preloadable(() => new Promise<typeof Field>((r) => (resolve = r)));

    act(() =>
      root.render(
        <Suspense fallback={<p>loading</p>}>
          <Deferred label="検索" />
        </Suspense>,
      ),
    );
    expect(host.textContent).toContain("loading");

    await act(async () => resolve(Field));
    expect(host.querySelector("input")).not.toBeNull();
    expect(document.activeElement?.getAttribute("aria-label")).toBe("検索");
  });

  it("読み込みに失敗したら、次の preload でやり直す", async () => {
    const load = vi
      .fn<() => Promise<typeof Field>>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(Field);
    const Deferred = preloadable(load);

    await expect(Deferred.preload()).rejects.toThrow("offline");
    await expect(Deferred.preload()).resolves.toBe(Field);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("preloadWhenIdle は手が空くまで読まず、取り消せる", () => {
    const callbacks: IdleRequestCallback[] = [];
    vi.stubGlobal("requestIdleCallback", (cb: IdleRequestCallback) => callbacks.push(cb));
    vi.stubGlobal("cancelIdleCallback", (id: number) => callbacks.splice(id - 1, 1));
    const preload = vi.fn(async () => undefined);

    preloadWhenIdle([preload]);
    expect(preload).not.toHaveBeenCalled();
    callbacks[0]!({ didTimeout: false, timeRemaining: () => 10 });
    expect(preload).toHaveBeenCalledTimes(1);

    const cancel = preloadWhenIdle([preload]);
    cancel();
    expect(callbacks).toHaveLength(1);
  });
});
