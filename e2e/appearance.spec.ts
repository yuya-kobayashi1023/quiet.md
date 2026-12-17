/**
 * 見た目の規則を数値で確かめる（acceptance-criteria.md の「実機確認」だった A / B / C / H / M の項目）。
 *
 * 好みではなく、仕様に書いてある規則（design-system.md の Accent・Borders・Focus、principles §9）だけを
 * 計算済みスタイルと配置で検査する。色は CSS の変数（tokens）から読み、値を直書きしない。
 */
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

type Rgb = [number, number, number];

function parseRgb(css: string): Rgb {
  const m = css.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/);
  if (!m) throw new Error(`色を読めない: ${css}`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** WCAG 2.x のコントラスト比。 */
function contrast(a: string, b: string): number {
  const lum = (rgb: Rgb) => {
    const [r, g, bl] = rgb.map((v) => {
      const c = v / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    }) as Rgb;
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi, lo] = [lum(parseRgb(a)), lum(parseRgb(b))].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** CSS 変数を、計算済みの `rgb(...)` にそろえて返す。 */
async function tokens(page: Page, names: string[]): Promise<Record<string, string>> {
  return page.evaluate((list) => {
    const probe = document.createElement("div");
    document.body.append(probe);
    const out: Record<string, string> = {};
    for (const name of list) {
      probe.style.color = `var(${name})`;
      out[name] = getComputedStyle(probe).color;
    }
    probe.remove();
    return out;
  }, names);
}

// 色の切り替えの transition（120〜150ms）の途中を読まないよう、動きを減らす設定で見る（tokens.css で 1ms になる）。
test.use({ contextOptions: { reducedMotion: "reduce" } });

const PALETTES = ["mist", "ocean", "iris", "sakura", "amber", "olive", "clay", "graphite"] as const;

test("AC-A-3 AC-A-5: Sidebar は Content Area の上端から下端まで続き、設定の上に区切り線を置かない", async ({
  app,
  page,
}) => {
  await app.openNote("designing-quieter-software.md");
  // 通常の窓と、Top bar / Status bar が低くなる窓（AC-A-6 / AC-A-7）の両方で確かめる。
  for (const size of [{ width: 1280, height: 800 }, { width: 1024, height: 560 }]) {
    await page.setViewportSize(size);
    const layout = await page.evaluate(() => {
      const box = (selector: string) => {
        const el = document.querySelector(selector);
        if (!el) throw new Error(`${selector} が無い`);
        const r = el.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom, left: r.left, right: r.right };
      };
      return {
        viewport: { width: window.innerWidth, height: window.innerHeight },
        sidebar: box("aside.sidebar"),
        topbar: box(".topbar"),
        statusbar: box(".statusbar"),
        main: box("main"),
      };
    });
    // AC-A-3: Sidebar は窓の上端から下端まで 1 枚で続き、Top bar / Status bar はその右側にだけある。
    expect(layout.sidebar.top).toBe(0);
    expect(layout.sidebar.bottom).toBe(layout.viewport.height);
    for (const part of [layout.topbar, layout.main, layout.statusbar]) {
      expect(part.left).toBeGreaterThanOrEqual(layout.sidebar.right - 1);
    }
    expect(layout.topbar.top).toBe(layout.sidebar.top);
    expect(layout.statusbar.bottom).toBe(layout.sidebar.bottom);
  }

  // AC-A-5: 設定の行（Sidebar の最下部）とその直上の区分の間に、区切り線（border・hr・separator）が無い。
  const dividers = await page.evaluate(() => {
    const bottom = document.querySelector("aside.sidebar .sidebar-bottom");
    if (!bottom) throw new Error("設定の行が無い");
    const found: string[] = [];
    const style = (el: Element) => getComputedStyle(el);
    const lineWidth = (width: string, kind: string) => (kind === "none" || kind === "hidden" ? 0 : parseFloat(width));
    for (const el of [bottom, ...bottom.querySelectorAll("*")]) {
      const s = style(el);
      if (lineWidth(s.borderTopWidth, s.borderTopStyle) > 0) found.push(`${el.className} の上の線`);
      if (el.matches("hr, [role=separator]")) found.push(`${el.tagName} の区切り`);
    }
    // 直上の見えている兄弟の下の線も、設定の上の区切りになる。
    let prev = bottom.previousElementSibling;
    while (prev && prev.getBoundingClientRect().height === 0) prev = prev.previousElementSibling;
    if (prev) {
      const s = style(prev);
      if (lineWidth(s.borderBottomWidth, s.borderBottomStyle) > 0) found.push(`${prev.className} の下の線`);
      if (prev.matches("hr, [role=separator]")) found.push(`${prev.tagName} の区切り`);
    }
    return found;
  });
  expect(dividers).toEqual([]);
  // 区切りの代わりは hover の背景だけ（design-system.md §6）。
  const settings = page.locator(".sidebar-bottom").getByRole("button", { name: "設定" });
  const idle = await settings.evaluate((el) => getComputedStyle(el).backgroundColor);
  await settings.hover();
  await expect.poll(() => settings.evaluate((el) => getComputedStyle(el).backgroundColor)).not.toBe(idle);
});

test("AC-B-3: 開いているファイルの行だけが aria-current と選択色・濃い文字で示される", async ({ app, page }) => {
  await app.openNote("scratch.md");
  const active = app.noteRow("scratch.md");
  await expect(active).toHaveAttribute("aria-current", "true");
  await expect(app.notesSection.locator('[aria-current="true"]')).toHaveCount(1);

  const { "--selected": selected, "--sidebar": sidebar } = await tokens(page, ["--selected", "--sidebar"]);
  const look = (row: typeof active) =>
    row.evaluate((el) => ({ bg: getComputedStyle(el).backgroundColor, color: getComputedStyle(el.querySelector(".tree-label")!).color }));
  await expect.poll(async () => (await look(active)).bg).toBe(selected);
  const activeLook = await look(active);
  const otherLook = await look(app.noteRow("design.md"));
  expect(otherLook.bg).not.toBe(selected);
  expect(activeLook.bg).not.toBe(sidebar);
  // 選択の面と文字は、選ばれていない行より読みやすい（文字のコントラストが下がらない）。
  expect(contrast(activeLook.color, activeLook.bg)).toBeGreaterThanOrEqual(4.5);

  // 別のファイルを開くと、印はそちらへ移る。
  await app.openNote("design.md");
  await expect(app.noteRow("design.md")).toHaveAttribute("aria-current", "true");
  await expect(active).not.toHaveAttribute("aria-current", "true");
  await expect(app.notesSection.locator('[aria-current="true"]')).toHaveCount(1);
});

const SAMPLE = [
  "# Heading",
  "",
  "Body **bold** and *em* and `code` and [link](https://example.com).",
  "",
  "> quote",
  "",
  "- item",
  "1. one",
  "",
].join("\n");

/** 本文の各テキストの色・太さ・大きさ。記号（`ͼ` の marker クラスは生成名なので、文字で見分ける）も含む。 */
async function textRuns(page: Page) {
  return page.evaluate(() => {
    const runs: { text: string; color: string; weight: number; size: number; line: number }[] = [];
    const lines = [...document.querySelectorAll(".cm-content .cm-line")];
    const walker = document.createTreeWalker(document.querySelector(".cm-content")!, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.textContent ?? "";
      if (!text.trim()) continue;
      const el = node.parentElement!;
      const s = getComputedStyle(el);
      const line = el.closest(".cm-line")!;
      runs.push({
        text,
        color: s.color,
        weight: Number(s.fontWeight),
        size: parseFloat(s.fontSize),
        line: lines.indexOf(line),
      });
    }
    return runs;
  });
}

test("AC-C-7 AC-C-8: Markdown の記号は控えめな専用色で本文より強くせず、本文の色は決めた数色に収まる", async ({
  app,
  page,
}) => {
  await app.openNote("scratch.md");
  await app.useSourceEditing();
  await app.replaceBody(SAMPLE);
  await expect(app.editor).toContainText("one");
  const t = await tokens(page, ["--syntax-marker", "--text-editor", "--text-primary", "--accent-text", "--canvas"]);

  const runs = await textRuns(page);
  const markers = runs.filter((r) => /^(#|\*\*|\*|`|\[|\]|\(|\)|>|-|1\.)$/.test(r.text));
  // 記号はすべて描かれ、専用の色（--syntax-marker）で、本文と区別できる。
  expect(markers.map((r) => r.text)).toEqual(["#", "**", "**", "*", "*", "`", "`", "[", "]", "(", ")", ">", "-", "1."]);
  const body = runs.find((r) => r.text.startsWith("Body"))!;
  for (const marker of markers) {
    expect(marker.color, marker.text).toBe(t["--syntax-marker"]);
    // 控えめ: 本文より大きくせず、同じ行の語（見出し・太字の中身）より太くしない。
    const words = runs.filter((r) => r.line === marker.line && !markers.includes(r));
    expect(marker.size, marker.text).toBeLessThanOrEqual(body.size);
    expect(marker.weight, marker.text).toBeLessThanOrEqual(Math.max(...words.map((w) => w.weight)));
  }
  expect(t["--syntax-marker"]).not.toBe(t["--text-editor"]);
  // 記号の色は読める濃さを保つ（小さな文字の 4.5:1）。
  expect(contrast(t["--syntax-marker"]!, t["--canvas"]!)).toBeGreaterThanOrEqual(4.5);

  // AC-C-8: 本文（コードを除く）に出る文字の色は、見出し・本文・記号・リンクの 4 色まで。
  const allowed = new Set([t["--text-primary"], t["--text-editor"], t["--syntax-marker"], t["--accent-text"]]);
  const sourceColors = new Set(runs.map((r) => r.color));
  expect([...sourceColors].filter((c) => !allowed.has(c))).toEqual([]);
  expect(sourceColors.size).toBeLessThanOrEqual(4);

  // Live（整形表示）でも同じ。
  await app.viewTab("Source").click();
  await page.getByRole("group", { name: "編集方式" }).getByRole("button", { name: /ライブ/ }).click();
  await expect(app.viewTab("Live")).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Escape");
  const liveColors = new Set((await textRuns(page)).map((r) => r.color));
  expect([...liveColors].filter((c) => !allowed.has(c))).toEqual([]);
  expect(liveColors.size).toBeLessThanOrEqual(4);
});

test("AC-C-9: タイトルの g・y・p・q の下端が欠けない", async ({ app }) => {
  await app.openNote("scratch.md");
  await app.titleInput.fill("gyp qjg");
  const metrics = await app.titleInput.evaluate((el) => {
    const s = getComputedStyle(el);
    const ctx = document.createElement("canvas").getContext("2d")!;
    ctx.font = `${s.fontStyle} ${s.fontWeight} ${s.fontSize} ${s.fontFamily}`;
    const m = ctx.measureText((el as HTMLTextAreaElement).value);
    const contentHeight = el.clientHeight - parseFloat(s.paddingTop) - parseFloat(s.paddingBottom);
    return {
      ink: m.actualBoundingBoxAscent + m.actualBoundingBoxDescent,
      descent: m.actualBoundingBoxDescent,
      lineHeight: parseFloat(s.lineHeight),
      fontSize: parseFloat(s.fontSize),
      contentHeight,
      clientHeight: el.clientHeight,
      scrollHeight: el.scrollHeight,
    };
  });
  // 下に伸びる字があることを確かめてから（測り方が壊れていないこと）、行と枠に収まることを見る。
  expect(metrics.descent).toBeGreaterThan(0);
  expect(metrics.ink).toBeLessThanOrEqual(metrics.lineHeight);
  expect(metrics.lineHeight).toBeLessThanOrEqual(metrics.contentHeight + 0.5);
  // 枠からはみ出して切り取られていない。
  expect(metrics.scrollHeight).toBeLessThanOrEqual(metrics.clientHeight);
  await app.titleInput.press("Escape");
});

test("AC-H-10: Accent の色を大きな面（ボタン全面・Sidebar・選択行・カード）に使わない", async ({ app, page }) => {
  await app.openNote("scratch.md");

  /** 背景が Accent 系の色で、面積が大きい要素。小さい印（dirty dot・スイッチ）は許す。 */
  const accentSurfaces = () =>
    page.evaluate(() => {
      const probe = document.createElement("div");
      document.body.append(probe);
      const rgb = (name: string) => ((probe.style.color = `var(${name})`), getComputedStyle(probe).color);
      const accents = new Set(["--accent", "--accent-text", "--syntax-marker"].map(rgb));
      probe.remove();
      const large: string[] = [];
      let small = 0;
      for (const el of document.querySelectorAll("body *")) {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        if (!accents.has(getComputedStyle(el).backgroundColor)) continue;
        // 大きな面: 40×40 を超えるか、一辺が 48px を超えるもの。
        if (r.width * r.height > 40 * 40 || r.width > 48 || r.height > 48) {
          large.push(`${el.tagName}.${String(el.className)} ${Math.round(r.width)}x${Math.round(r.height)}`);
        } else small++;
      }
      return { large, small };
    });

  const settingsDialog = page.getByRole("dialog", { name: "設定" });
  const setColors = async (theme: string, palette: string) => {
    await page.evaluate(
      ([th, pa]) => {
        document.documentElement.dataset.theme = th;
        document.documentElement.dataset.palette = pa;
      },
      [theme, palette],
    );
    // 色の transition の途中の値を読まないよう、動いているアニメーションが終わるまで待つ。
    await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== "running"));
  };
  // 通常の画面（Sidebar・選択行・Top bar・ボタン）。
  for (const theme of ["light", "dark"] as const) {
    for (const palette of PALETTES) {
      await setColors(theme, palette);
      expect((await accentSurfaces()).large, `${theme}/${palette}`).toEqual([]);
    }
  }
  // Settings（オンのスイッチが Accent）を開いた状態。スイッチを拾えていることで、検査が色を見落としていないことも確かめる。
  await page.getByRole("button", { name: "設定" }).click();
  await expect(settingsDialog).toBeVisible();
  await expect(settingsDialog.getByRole("switch", { name: "自動保存" })).toHaveAttribute("aria-checked", "true");
  for (const theme of ["light", "dark"] as const) {
    for (const palette of PALETTES) {
      await setColors(theme, palette);
      const found = await accentSurfaces();
      expect(found.large, `${theme}/${palette}`).toEqual([]);
      expect(found.small, `${theme}/${palette}`).toBeGreaterThan(0);
    }
  }
});

test("AC-M-2: キーボードで移した focus には、Canvas に対して 3:1 以上の focus ring が必ず出る", async ({
  app,
  page,
}) => {
  await app.openNote("scratch.md");
  const { "--canvas": canvas } = await tokens(page, ["--canvas"]);
  // Sidebar の先頭から Tab で一巡する。
  await app.noteRow("scratch.md").focus();
  const seen = new Set<string>();
  const missing: string[] = [];
  for (let i = 0; i < 40; i++) {
    await page.keyboard.press("Tab");
    const state = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (!el || el === document.body) return null;
      const s = getComputedStyle(el);
      return {
        key: `${el.tagName}|${el.getAttribute("aria-label") ?? el.textContent?.trim().slice(0, 24) ?? ""}`,
        visible: el.matches(":focus-visible"),
        // 文字入力欄はキャレットが focus を示す（CodeMirror・タイトル）。
        textEntry: el.isContentEditable || el.matches("input[type=text], input:not([type]), textarea"),
        outline: s.outlineStyle !== "none" && parseFloat(s.outlineWidth) >= 1 ? s.outlineColor : null,
        shadow: s.boxShadow !== "none" ? s.boxShadow : null,
      };
    });
    if (!state) continue;
    if (seen.has(state.key)) continue;
    seen.add(state.key);
    if (state.textEntry) continue;
    if (!state.visible) missing.push(`${state.key}: :focus-visible にならない`);
    else if (state.outline) {
      if (contrast(state.outline, canvas!) < 3) missing.push(`${state.key}: focus ring のコントラスト不足`);
    } else if (!state.shadow) missing.push(`${state.key}: focus ring が無い`);
  }
  // 一巡で Sidebar・Top bar の操作に届いていること（検査が空振りしていない）。
  expect(seen.size).toBeGreaterThanOrEqual(8);
  expect(missing).toEqual([]);
});

test("AC-M-6: 保存失敗と外部変更の競合は、色だけでなくアイコンと文言で示し、強制カラーでも読める", async ({
  app,
  page,
}) => {
  await app.openNote("scratch.md");
  const check = async (message: RegExp) => {
    const banner = page.getByRole("alert");
    await expect(banner).toBeVisible();
    await expect(banner).toContainText(message);
    const icon = banner.locator(".banner-icon");
    await expect(icon).toBeVisible();
    const box = await icon.boundingBox();
    expect(box!.width).toBeGreaterThanOrEqual(12);
    // 強制カラー（ハイコントラスト）では色が消える。そのときもアイコンと文言は残る。
    await page.emulateMedia({ forcedColors: "active" });
    await expect(icon).toBeVisible();
    await expect(banner).toContainText(message);
    await page.emulateMedia({ forcedColors: "none" });
  };

  await page.evaluate(() =>
    (window as unknown as { __quietFallback: { setSaveError: (c: string | null) => void } }).__quietFallback.setSaveError(
      "PERMISSION_DENIED",
    ),
  );
  await app.focusEditorEnd();
  await page.keyboard.type("unsaved");
  await page.keyboard.press("Control+S");
  await check(/書き込みが拒否されました/);
  // Sidebar の印も、色の点だけでなく名前（読み上げ）を持つ。
  await expect(app.noteRow("scratch.md").getByRole("img", { name: "保存に問題があります" })).toBeVisible();

  await page.evaluate(() =>
    (window as unknown as { __quietFallback: { setSaveError: (c: string | null) => void } }).__quietFallback.setSaveError(null),
  );
  await page.getByRole("alert").getByRole("button", { name: "再試行" }).click();
  await expect(page.getByRole("alert")).toHaveCount(0);

  // 未保存のまま外で書き換わる → 競合。
  await app.focusEditorEnd();
  await page.keyboard.type(" local");
  await expect(app.dirtyDot).toBeVisible();
  await page.evaluate(() =>
    (
      window as unknown as { __quietFallback: { externalChange: (p: string, c: string) => void } }
    ).__quietFallback.externalChange("/notes/scratch.md", "changed outside\n"),
  );
  await check(/エディタの外で変更/);
});
