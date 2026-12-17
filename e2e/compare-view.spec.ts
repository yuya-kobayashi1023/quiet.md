/**
 * 比べる画面（ADR-038 §2、ADR-037 §4）。入口（競合の banner・Command Palette）は PR5 / PR6 で作るので、
 * ここでは開発サーバーでだけ生える `window.__quietCompare` から直接開く。
 *
 * - AC-R-5: 閉じると、開く前と同じ画面（モード・Sidebar の開閉・スクロール位置・カーソル位置）に戻る
 * - AC-R-8: 出入りの動きは reduced motion で止まり、全画面のフェードを使わない
 * - 5 MB の差分は Worker で計算し、結果を受け取る前に閉じて編集へ戻れる（AC-T-13 の一部）。
 *   計算中に UI thread が止まらないこと自体（応答の遅れ）は、ここでは検査しない
 */
import type { Page } from "@playwright/test";
import { expect, QuietApp, test } from "./fixtures";

interface CompareRequest {
  mine: string;
  theirs: string;
  heading: string;
  theirsLabel: string;
}

async function openCompare(page: Page, request: CompareRequest): Promise<void> {
  await page.evaluate(
    (r) => (window as unknown as { __quietCompare: (r: unknown) => void }).__quietCompare(r),
    request,
  );
}

function region(page: Page) {
  return page.getByRole("region", { name: "外部の版との差分" });
}

function statusBar(page: Page) {
  return page.getByRole("contentinfo");
}

async function externalChange(page: Page, path: string, content: string): Promise<void> {
  await page.evaluate(
    ([p, text]) =>
      (
        window as unknown as { __quietFallback: { externalChange: (path: string, content: string) => void } }
      ).__quietFallback.externalChange(p!, text!),
    [path, content],
  );
}

const LONG = Array.from({ length: 160 }, (_, i) => `段落 ${i + 1} の本文です。静かに書くための長い文書。`).join("\n");

async function snapshot(app: QuietApp) {
  const { page } = app;
  return {
    mode: await page.locator("main.workspace").getAttribute("data-mode"),
    sidebar: await page.locator(".app").getAttribute("data-sidebar"),
    cursor: await statusBar(page).getByText(/^Ln \d+, Col \d+$/).textContent(),
    scroll: await page.evaluate(() => ({
      editor: document.querySelector(".editor-pane")?.scrollTop ?? 0,
      preview: document.querySelector(".preview-pane")?.scrollTop ?? 0,
    })),
  };
}

/** 同期スクロールや Preview の描画が落ち着くまで待ってから、画面の状態を読む。 */
async function stableSnapshot(app: QuietApp) {
  let previous = JSON.stringify(await snapshot(app));
  await expect
    .poll(async () => {
      const next = JSON.stringify(await snapshot(app));
      const stable = next === previous;
      previous = next;
      return stable;
    }, { intervals: [100, 100, 200] })
    .toBe(true);
  return JSON.parse(previous) as Awaited<ReturnType<typeof snapshot>>;
}

for (const mode of ["Source", "Split", "Read"] as const) {
  test(`AC-R-5: ${mode} で比べる画面を閉じると、モード・Sidebar・スクロール・カーソルが元に戻る`, async ({ app, page }) => {
    await app.openNote("scratch.md");
    await externalChange(page, "/notes/scratch.md", LONG);
    await expect(app.editor).toContainText("段落 1 の本文");
    if (mode === "Source") await app.useSourceEditing();
    // カーソルを本文の中ほどへ置き、ペインをスクロールしておく。
    await app.editor.click();
    await page.keyboard.press("Control+End");
    for (let i = 0; i < 40; i += 1) await page.keyboard.press("ArrowUp");
    await page.keyboard.press("End");
    if (mode !== "Source") await app.viewTab(mode).click();
    await expect(page.locator("main.workspace")).toHaveAttribute("data-mode", mode === "Source" ? "write" : mode.toLowerCase());
    // 利用者が操作するペインだけをスクロールする（Split ではもう片方は同期スクロールで付いてくる）。
    await page.evaluate((selector) => {
      const pane = document.querySelector<HTMLElement>(selector)!;
      pane.scrollTop = Math.floor((pane.scrollHeight - pane.clientHeight) / 3);
    }, mode === "Read" ? ".preview-pane" : ".editor-pane");
    if (mode !== "Read") await app.editor.focus();
    await expect(page.locator(".preview-pane .preview")).toHaveCount(mode === "Source" ? 0 : 1);
    const before = await stableSnapshot(app);
    expect(before.cursor).not.toBe("Ln 1, Col 1");

    await openCompare(page, { mine: LONG, theirs: LONG.replace("段落 80 の", "段落 80 の（外部）"), heading: "外部の版との差分", theirsLabel: "外部" });
    await expect(region(page)).toBeVisible();
    await expect(region(page)).toContainText("1 か所");
    await expect(region(page)).toBeFocused();
    // 下の画面は覆われて操作できない（外してはいない）。
    for (const pane of await page.locator("main.workspace > .pane").all()) {
      await expect(pane).toHaveJSProperty("inert", true);
    }
    const cover = await page.evaluate(() => {
      const r = document.querySelector(".compare")!.getBoundingClientRect();
      return [...document.querySelectorAll<HTMLElement>("main.workspace > .pane")]
        .map((pane) => pane.getBoundingClientRect())
        .filter((p) => p.width > 0)
        .every((p) => p.left >= r.left - 1 && p.right <= r.right + 1 && p.top >= r.top - 1 && p.bottom <= r.bottom + 1);
    });
    expect(cover).toBe(true);
    await expect(page.locator(".compare-line--theirs")).toHaveAttribute("data-label", "外部");

    await page.keyboard.press("Escape");
    await expect(region(page)).toHaveCount(0);
    await expect(page.locator("main.workspace > .pane").first()).toHaveJSProperty("inert", false);
    await expect.poll(() => snapshot(app)).toEqual(before);
    expect(await stableSnapshot(app)).toEqual(before);
    if (mode !== "Read") {
      await expect(app.editor).toBeFocused();
      // カーソルも同じ場所にある（そのまま書き足せる）。
      await page.keyboard.type("追記");
      await expect(page.locator(".cm-line", { hasText: "追記" })).toContainText("静かに書くための長い文書。追記");
    }
  });
}

test("AC-R-5: 閉じるボタンでも閉じ、比べる画面の本文は書き換えられない", async ({ app, page }) => {
  await openCompare(page, { mine: "a\nb\nc", theirs: "a\nB\nc", heading: "外部の版との差分", theirsLabel: "外部" });
  await expect(region(page)).toContainText("1 か所");
  await expect(page.locator(".compare .cm-content")).toHaveAttribute("contenteditable", "false");
  await page.getByRole("button", { name: "閉じる（Esc）" }).click();
  await expect(region(page)).toHaveCount(0);
  await expect(app.editor).toBeVisible();
});

test.describe("AC-R-8: 動きを減らす設定", () => {
  test.use({ contextOptions: { reducedMotion: "reduce" } });

  test("reduced motion では比べる画面は動かない", async ({ app: _app, page }) => {
    await openCompare(page, { mine: "a", theirs: "b", heading: "外部の版との差分", theirsLabel: "外部" });
    await expect(region(page)).toBeVisible();
    expect(await region(page).evaluate((el) => getComputedStyle(el).animationName)).toBe("none");
  });
});

test("AC-R-8: 出入りの動きは比べる画面の小さな移動だけで、全画面のフェードを使わない", async ({ app: _app, page }) => {
  await openCompare(page, { mine: "a", theirs: "b", heading: "外部の版との差分", theirsLabel: "外部" });
  await expect(region(page)).toBeVisible();
  const motion = await region(page).evaluate((el) => {
    const name = getComputedStyle(el).animationName;
    let keyframes = "";
    for (const sheet of document.styleSheets) {
      for (const rule of sheet.cssRules) {
        if (rule instanceof CSSKeyframesRule && rule.name === name) keyframes = rule.cssText;
      }
    }
    const animated = [...document.querySelectorAll<HTMLElement>(".app, .main, main.workspace, .pane")]
      .filter((e) => getComputedStyle(e).animationName !== "none")
      .map((e) => e.className);
    return { name, keyframes, animated };
  });
  expect(motion.name).toBe("compare-enter");
  expect(motion.keyframes).toContain("transform");
  expect(motion.keyframes).not.toContain("opacity");
  expect(motion.animated).toEqual([]);
});

test("AC-T-13: 5 MB の差分は Worker で計算し、結果を受け取る前に閉じて編集へ戻れる", async ({ app, page }) => {
  // ブラウザの Worker 生成を Playwright 側でも監視し、メインスレッドへのサイレント退行を検出する。
  const browserWorkerUrls: string[] = [];
  page.on("worker", (w) => browserWorkerUrls.push(w.url()));
  const compareWorkerEvents = () => browserWorkerUrls.filter((u) => u.includes("compare-worker.ts")).length;

  // 実アプリのコードを汚さずにテスト側から Worker を透過的に観測する。
  // Part 1 では結果の配送だけを一時保留し、「結果を受け取る前（計算中表示のまま）に閉じて編集へ戻れる」順序を確かめる。
  // Worker が計算を終えたかどうかは問わない。Esc の処理が遅れても通るので、UI thread の停止は検出しない。
  const expectedHunks = await page.evaluate(() => {
    const NativeWorker = window.Worker;
    const probe = {
      createdUrls: [] as string[],
      posted: [] as { id: number; mineLen: number; theirsLen: number }[],
      received: [] as { id: number; count: number; precise: boolean }[],
      errors: 0,
      terminated: 0,
      holdResults: true,
    };

    class ObservedWorker extends NativeWorker {
      private listenerMap = new Map<EventListenerOrEventListenerObject, { wrapped: EventListener; active: boolean }>();

      constructor(scriptURL: string | URL, options?: WorkerOptions) {
        super(scriptURL, options);
        probe.createdUrls.push(String(scriptURL));
        super.addEventListener("error", () => {
          probe.errors += 1;
        });
      }

      override postMessage(message: unknown, options?: StructuredSerializeOptions | Transferable[]): void {
        const job = message as { id?: number; mine?: string; theirs?: string } | null;
        if (job && typeof job.mine === "string" && typeof job.theirs === "string") {
          probe.posted.push({ id: job.id ?? -1, mineLen: job.mine.length, theirsLen: job.theirs.length });
        }
        if (Array.isArray(options)) super.postMessage(message, options);
        else super.postMessage(message, options);
      }

      override addEventListener(
        type: string,
        listener: EventListenerOrEventListenerObject,
        options?: boolean | AddEventListenerOptions,
      ): void {
        if (type === "message") {
          const entry = {
            active: true,
            wrapped: (event: Event) => {
              if (!entry.active) return;
              // Part 1 で保留中は結果を配送せず、画面を「計算中」のままにする。
              if (probe.holdResults) return;
              const data = (event as MessageEvent<{ id?: number; model?: { count: number; precise: boolean } }>).data;
              if (data?.model) {
                probe.received.push({ id: data.id ?? -1, count: data.model.count, precise: data.model.precise });
              }
              if (typeof listener === "function") listener.call(this, event);
              else listener.handleEvent(event);
            },
          };
          this.listenerMap.set(listener, entry);
          super.addEventListener(type, entry.wrapped, options);
          return;
        }
        super.addEventListener(type, listener, options);
      }

      override removeEventListener(
        type: string,
        listener: EventListenerOrEventListenerObject,
        options?: boolean | EventListenerOptions,
      ): void {
        if (type === "message") {
          const entry = this.listenerMap.get(listener);
          if (entry) {
            entry.active = false;
            this.listenerMap.delete(listener);
            super.removeEventListener(type, entry.wrapped, options);
            return;
          }
        }
        super.removeEventListener(type, listener, options);
      }

      override terminate(): void {
        for (const entry of this.listenerMap.values()) entry.active = false;
        probe.terminated += 1;
        super.terminate();
      }
    }

    window.Worker = ObservedWorker as unknown as typeof Worker;

    // 5 MB の 2 つの版を線形時間で生成する（不要な中間 join で GC 圧を作らない）。
    const lines: string[] = [];
    let totalLength = 0;
    for (let i = 0; totalLength < 5_000_000; i += 1) {
      for (let j = 0; j < 1000; j += 1) {
        const line = `${i}-${j} 静かな Markdown エディタの長い本文。The quick brown fox.`;
        lines.push(line);
        totalLength += line.length + 1;
      }
    }
    const mine = lines.join("\n");
    const theirs = lines.map((l, k) => (k % 997 === 0 ? `${l}（外部で追記）` : l)).join("\n");
    const w = window as unknown as {
      __mine: string;
      __theirs: string;
      __workerProbe: typeof probe;
    };
    w.__mine = mine;
    w.__theirs = theirs;
    w.__workerProbe = probe;
    return Math.ceil(lines.length / 997);
  });

  const readProbe = () =>
    page.evaluate(
      () =>
        (
          window as unknown as {
            __workerProbe: {
              createdUrls: string[];
              posted: { id: number; mineLen: number; theirsLen: number }[];
              received: { id: number; count: number; precise: boolean }[];
              errors: number;
              terminated: number;
              holdResults: boolean;
            };
          }
        ).__workerProbe,
    );

  // Part 1: 5 MB の差分の結果を受け取る前（計算中表示のまま）に、Esc で閉じて編集へ戻れる。
  await app.editor.click();
  await page.evaluate(() => {
    const w = window as unknown as { __mine: string; __theirs: string; __quietCompare: (r: unknown) => void };
    w.__quietCompare({ mine: w.__mine, theirs: w.__theirs, heading: "外部の版との差分", theirsLabel: "外部" });
  });
  await expect(region(page)).toBeVisible();
  await expect(page.locator(".compare-summary")).toContainText("差分を計算しています");
  await expect(page.locator(".compare-body")).toHaveAttribute("data-status", "computing");
  await expect
    .poll(async () => (await readProbe()).posted.length)
    .toBe(1);
  // StrictMode の付け直しでも 5 MB × 2 の postMessage は 1 回だけ。結果到着前なので received は 0。
  const duringCompute = await readProbe();
  expect(duringCompute.createdUrls).toHaveLength(1);
  expect(duringCompute.createdUrls[0]).toContain("compare-worker.ts");
  expect(duringCompute.posted[0]!.mineLen).toBeGreaterThanOrEqual(5_000_000);
  expect(duringCompute.posted[0]!.theirsLen).toBeGreaterThanOrEqual(5_000_000);
  expect(duringCompute.received).toHaveLength(0);
  expect(duringCompute.errors).toBe(0);
  // page.on("worker") は非同期に届くため、件数は poll で待つ。terminate 前（Worker が生きている間）に 1 件目を確かめる。
  await expect.poll(compareWorkerEvents).toBe(1);

  // 結果を受け取らないまま Esc で閉じられ、Worker は terminate され、Editor が入力を受け付ける。
  await page.keyboard.press("Escape");
  await expect(region(page)).toHaveCount(0);
  await expect.poll(async () => (await readProbe()).terminated).toBe(1);
  expect((await readProbe()).received).toHaveLength(0);
  await expect(app.editor).toBeFocused();
  await page.keyboard.type("応答確認");
  await expect(app.editor).toContainText("応答確認");

  // Part 2: 保留を外して再度 5 MB の差分を開くと、新しい実 Worker で最後まで計算して結果を表示する。
  await page.evaluate(() => {
    const w = window as unknown as {
      __mine: string;
      __theirs: string;
      __quietCompare: (r: unknown) => void;
      __workerProbe: { holdResults: boolean };
    };
    w.__workerProbe.holdResults = false;
    w.__quietCompare({ mine: w.__mine, theirs: w.__theirs, heading: "外部の版との差分", theirsLabel: "外部" });
  });
  await expect(region(page)).toContainText(`${expectedHunks} か所`);
  await expect(page.locator(".compare-body")).toHaveAttribute("data-status", "ready");
  await expect(page.locator(".compare .cm-content")).toHaveAttribute("contenteditable", "false");
  await expect(page.locator(".compare-line--theirs").first()).toHaveAttribute("data-label", "外部");

  const afterComplete = await readProbe();
  expect(afterComplete.errors).toBe(0);
  expect(afterComplete.createdUrls).toHaveLength(2);
  expect(afterComplete.posted).toHaveLength(2);
  expect(afterComplete.received).toEqual([{ id: afterComplete.posted[1]!.id, count: expectedHunks, precise: true }]);
  await expect.poll(compareWorkerEvents).toBe(2);

  await page.keyboard.press("Escape");
  await expect(region(page)).toHaveCount(0);
  // 完了後の通常クローズでは Worker を殺さず次回へ再利用する。
  expect((await readProbe()).terminated).toBe(1);
});
