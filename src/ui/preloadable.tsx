/**
 * 先読みできる遅延読み込みの部品（docs/knowledge/lazy-loading-entry-budget.md）。
 *
 * `React.lazy` だけだと、読み込み済みでも初回の描画は一度 Suspense に落ちる。
 * 入力欄を持つ画面（コマンドパレット・検索など）でこれが起きると、開くキーを押してから
 * 入力欄がフォーカスを取るまでの間に打った文字（IME の変換を含む）が本文へ入る。
 *
 * `preloadable` は、先読みが済んでいれば Suspense を通さず同じ描画で中身を出す。
 * 先読み前に開いたときだけ従来どおり `React.lazy` で待つ。どちらを使うかは
 * マウントした時点で決めて固定する（途中で切り替えると作り直しになり、入力中の状態が消える）。
 */

import { lazy, useState, type ComponentType, type JSX } from "react";

export interface Preloadable<P extends object> {
  (props: P): JSX.Element;
  /** 読み込みを始める。何度呼んでもよい。失敗したら次の呼び出しでやり直す。 */
  preload: () => Promise<ComponentType<P>>;
}

export function preloadable<P extends object>(
  load: () => Promise<ComponentType<P>>,
): Preloadable<P> {
  let loaded: ComponentType<P> | null = null;
  let pending: Promise<ComponentType<P>> | null = null;

  const preload = () => {
    pending ??= load().then(
      (component) => {
        loaded = component;
        return component;
      },
      (error: unknown) => {
        pending = null;
        throw error;
      },
    );
    return pending;
  };

  const Lazy = lazy(async () => ({ default: await preload() })) as unknown as ComponentType<P>;

  function Deferred(props: P): JSX.Element {
    const [Loaded] = useState(() => loaded);
    return Loaded ? <Loaded {...props} /> : <Lazy {...props} />;
  }

  return Object.assign(Deferred, { preload });
}

/**
 * 起動して手が空いたときに先読みする。最初の描画と最初の入力の邪魔をしない。
 * 戻り値で予約を取り消せる（effect の後片付け用）。
 *
 * `mark` を渡すと、すべて読み終えた（失敗も含む）ときに User Timing の mark
 * `quiet:preloaded:<mark>` を残す。E2E が「先読みが済んだ」ことを決定的に待つための目印。
 */
export function preloadWhenIdle(
  preloads: ReadonlyArray<() => Promise<unknown>>,
  mark?: string,
): () => void {
  const run = () => {
    void Promise.allSettled(preloads.map((preload) => preload())).then(() => {
      if (mark) performance.mark(`quiet:preloaded:${mark}`);
    });
  };
  if (typeof window.requestIdleCallback === "function") {
    const id = window.requestIdleCallback(run, { timeout: 3000 });
    return () => window.cancelIdleCallback(id);
  }
  const id = window.setTimeout(run, 500);
  return () => window.clearTimeout(id);
}
