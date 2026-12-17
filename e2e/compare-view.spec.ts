/**
 * 比べる画面（ADR-038 §2、ADR-037 §4）。入口（競合の banner・Command Palette）は PR5 / PR6 で作るので、
 * ここでは開発サーバーでだけ生える `window.__quietCompare` から直接開く。
 *
 * - AC-R-5: 閉じると、開く前と同じ画面（モード・Sidebar の開閉・スクロール位置・カーソル位置）に戻る
 * - AC-R-8: 出入りの動きは reduced motion で止まり、全画面のフェードを使わない
 * - 5 MB の差分の計算中も UI thread を止めない（AC-T-13。計算は Worker）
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

test("AC-T-13: 5 MB の差分の計算中も UI thread を止めない（Worker で計算する）", async ({ app: _app, page }) => {
  // 5 MB の 2 つの版をページの中で作る（テストとの受け渡しを軽くする）。
  await page.evaluate(() => {
    const lines: string[] = [];
    for (let i = 0; lines.join("\n").length < 5_000_000; i += 1) {
      for (let j = 0; j < 1000; j += 1) lines.push(`${i}-${j} 静かな Markdown エディタの長い本文。The quick brown fox.`);
    }
    const mine = lines.join("\n");
    const theirs = lines.map((l, k) => (k % 997 === 0 ? `${l}（外部で追記）` : l)).join("\n");
    const w = window as unknown as { __mine: string; __theirs: string; __lags: number[]; __stop: boolean };
    w.__mine = mine;
    w.__theirs = theirs;
  });

  // 計算中のイベントループの遅れを 16ms ごとに測る。入力の処理もこの遅れだけ待たされる。
  const lags = await page.evaluate(async () => {
    const w = window as unknown as {
      __mine: string;
      __theirs: string;
      __quietCompare: (r: unknown) => void;
    };
    const lags: number[] = [];
    let last = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      lags.push(now - last - 16);
      last = now;
    }, 16);
    w.__quietCompare({ mine: w.__mine, theirs: w.__theirs, heading: "外部の版との差分", theirsLabel: "外部" });
    const started = performance.now();
    // 計算が終わる（見出しに か所 が出る）まで。
    await new Promise<void>((resolve) => {
      const check = () => {
        const text = document.querySelector(".compare-summary")?.textContent ?? "";
        if (/か所/.test(text)) resolve();
        else setTimeout(check, 5);
      };
      check();
    });
    clearInterval(timer);
    return { lags, ms: performance.now() - started };
  });

  expect(lags.lags.length).toBeGreaterThan(0);
  // 計算そのもの（5 MB で約 0.3 秒）は Worker で走るので、計算中の遅れは 1 回の入力の目安（100ms）より短い。
  // 計算の最後に結果を受け取る 1 回だけは、5 MB の受け渡しで少し長くなってよい。
  const sorted = [...lags.lags].sort((a, b) => b - a);
  expect(sorted[1] ?? 0, `遅れ（大きい順）: ${sorted.slice(0, 5).map((n) => n.toFixed(0)).join(", ")}ms`).toBeLessThan(100);
  await expect(region(page)).toContainText("か所");
  await page.keyboard.press("Escape");
  await expect(region(page)).toHaveCount(0);
});
