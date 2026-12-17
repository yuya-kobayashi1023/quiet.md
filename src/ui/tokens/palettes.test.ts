// @vitest-environment jsdom
import { afterAll, beforeAll, expect, it } from "vitest";
import { PALETTES } from "@/services/settings-service";
import { readFileSync } from "node:fs";

const palettesCss = readFileSync("src/ui/tokens/palettes.css", "utf8");
const tokensCss = readFileSync("src/ui/tokens/tokens.css", "utf8");

const root = document.documentElement;
const style = document.createElement("style");

const PALETTE_TOKENS = [
  "canvas",
  "desk",
  "rail",
  "rail-mark",
  "rail-ink",
  "mode",
  "mode-ink",
  "editing",
  "sidebar",
  "selected",
  "border",
  "text-primary",
  "text-prose",
  "text-secondary",
  "text-muted",
  "text-subtle",
  "accent",
  "accent-text",
  "syntax-marker",
  "selection",
] as const;

const SWATCH_TOKENS = [
  "canvas",
  "desk",
  "rail",
  "rail-mark",
  "rail-ink",
  "mode",
  "selected",
  "accent",
  "text-primary",
  "text-secondary",
  "text-muted",
] as const;

const SHARED_COLOR_TOKENS = [
  "code-keyword",
  "code-string",
  "code-number",
  "code-comment",
  "code-entity",
  "success",
  "error",
  "selection-text",
] as const;

interface CssBlock {
  selectors: string[];
  vars: Record<string, string>;
}

function parseCssBlocks(css: string): CssBlock[] {
  const cleaned = css
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/@import[^;]+;/g, "");
  const blocks: CssBlock[] = [];
  for (const match of cleaned.matchAll(/([^{}@]+)\{([^{}]+)\}/g)) {
    const selectors = match[1]!
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const vars: Record<string, string> = {};
    for (const decl of match[2]!.matchAll(/--([a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
      vars[decl[1]!] = decl[2]!.trim().toLowerCase();
    }
    if (Object.keys(vars).length > 0) blocks.push({ selectors, vars });
  }
  return blocks;
}

const paletteBlocks = parseCssBlocks(palettesCss);
const sharedBlocks = parseCssBlocks(tokensCss);

function parsedPaletteVars(id: string, theme: "light" | "dark"): Record<string, string> {
  const target =
    theme === "light"
      ? `[data-palette="${id}"]`
      : `[data-theme="dark"] [data-palette="${id}"]`;
  const found = paletteBlocks.find((b) => b.selectors.includes(target));
  expect(found, `palettes.css に ${theme} の ${id} ブロックがある`).toBeDefined();
  return found!.vars;
}

function parsedSharedVars(theme: "light" | "dark"): Record<string, string> {
  const target = theme === "light" ? '[data-theme="light"]' : ':root[data-theme="dark"]';
  const found = sharedBlocks.find((b) => b.selectors.includes(target));
  expect(found, `tokens.css に ${theme} の共有トークンがある`).toBeDefined();
  return found!.vars;
}

beforeAll(() => {
  style.textContent = palettesCss + tokensCss.replace(/@import[^;]+;/, "");
  document.head.append(style);
});

afterAll(() => {
  style.remove();
  delete root.dataset.theme;
  delete root.dataset.palette;
});

function luminance(hex: string): number {
  expect(hex).toMatch(/^#[0-9a-f]{6}$/i);
  const channel = (offset: number) => {
    const n = parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function contrastRatio(fgHex: string, bgHex: string): number {
  const a = luminance(fgHex) + 0.05;
  const b = luminance(bgHex) + 0.05;
  return Math.max(a / b, b / a);
}

it("AC-H-5: 既定の Mist の canvas は Light #fdfefb、Dark #1b2425", () => {
  expect(parsedPaletteVars("mist", "light").canvas).toBe("#fdfefb");
  expect(parsedPaletteVars("mist", "dark").canvas).toBe("#1b2425");

  // data-palette 未指定（初期状態）と mist 明示の双方で同じ値になる。
  for (const palette of [undefined, "mist"] as const) {
    if (palette) root.dataset.palette = palette;
    else delete root.dataset.palette;

    root.dataset.theme = "light";
    expect(getComputedStyle(root).getPropertyValue("--canvas").trim().toLowerCase()).toBe("#fdfefb");

    root.dataset.theme = "dark";
    expect(getComputedStyle(root).getPropertyValue("--canvas").trim().toLowerCase()).toBe("#1b2425");
  }
});

it.each(["light", "dark"] as const)(
  "AC-H-6 AC-M-7: %s の全 8 配色で見本と画面が一致し、小さな文字も 4.5:1 以上を満たす",
  (theme) => {
    expect(PALETTES).toHaveLength(8);
    const shared = parsedSharedVars(theme);
    for (const token of SHARED_COLOR_TOKENS) {
      expect(shared[token], `${theme} tokens.css --${token}`).toMatch(/^#[0-9a-f]{6}$/);
    }

    root.dataset.theme = theme;
    const backgrounds = new Set<string>();
    for (const { id } of PALETTES) {
      const parsed = parsedPaletteVars(id, theme);
      for (const token of PALETTE_TOKENS) {
        expect(parsed[token], `${theme} ${id} palettes.css --${token}`).toMatch(/^#[0-9a-f]{6}$/);
      }
      // Pure black / pure white を基調にしない（AGENTS.md §8）。
      expect(parsed.canvas).not.toBe("#ffffff");
      expect(parsed.canvas).not.toBe("#000000");

      root.dataset.palette = id;
      const css = getComputedStyle(root);
      const color = (role: string) => css.getPropertyValue("--" + role).trim().toLowerCase();
      expect(color("canvas")).toBe(parsed.canvas);
      backgrounds.add(color("canvas"));

      // ThemePicker の見本（<span data-palette={id}>）と画面のトークンが一致する。
      const sample = document.createElement("span");
      sample.dataset.palette = id;
      document.body.append(sample);
      const preview = getComputedStyle(sample);
      for (const role of SWATCH_TOKENS) {
        const expected = color(role);
        expect(expected, `${theme} ${id}: --${role}`).toBe(parsed[role]);
        expect(preview.getPropertyValue("--" + role).trim().toLowerCase(), `${theme} ${id} swatch --${role}`).toBe(
          expected,
        );
      }
      sample.remove();

      const check = (ink: string, paper: string, min = 4.5) => {
        const fg = parsed[ink] ?? shared[ink] ?? color(ink);
        const bg = parsed[paper] ?? shared[paper] ?? color(paper);
        expect(color(ink)).toBe(fg);
        expect(color(paper)).toBe(bg);
        expect(contrastRatio(fg, bg), `${theme} ${id}: ${ink}(${fg}) / ${paper}(${bg})`).toBeGreaterThanOrEqual(min);
      };

      for (const bg of ["canvas", "desk", "sidebar", "editing", "selected"]) {
        for (const fg of [
          "text-primary",
          "text-prose",
          "text-secondary",
          "text-muted",
          "text-subtle",
          "accent-text",
          "syntax-marker",
        ]) {
          check(fg, bg, 4.5);
        }
      }
      for (const bg of ["canvas", "sidebar", "editing"]) {
        for (const fg of [
          "code-keyword",
          "code-string",
          "code-number",
          "code-comment",
          "code-entity",
          "success",
          "error",
        ]) {
          check(fg, bg, 4.5);
        }
      }
      check("rail-ink", "rail", 4.5);
      check("mode-ink", "mode", 4.5);
      check("selection-text", "selection", 4.5);
      // Focus ring（design-system.md §12: --accent-text は canvas に対して 3:1 以上）
      check("accent-text", "canvas", 3.0);
    }
    expect(backgrounds.size).toBe(PALETTES.length);
  },
);

it("AC-E-12: Dark theme の全 8 配色で Preview の文字・見出し・引用・リンク・コードが 4.5:1 以上で可読", () => {
  const shared = parsedSharedVars("dark");
  for (const { id } of PALETTES) {
    const vars = parsedPaletteVars(id, "dark");
    const canvasLum = luminance(vars.canvas!);
    const sidebarLum = luminance(vars.sidebar!);
    // Dark theme は暗い背景に明るい文字（CSS 反転ではなく独立スキーマ）。
    expect(canvasLum, `${id} dark canvas luminance`).toBeLessThan(0.05);
    expect(sidebarLum, `${id} dark sidebar luminance`).toBeLessThan(0.05);

    for (const role of ["text-primary", "text-prose", "text-muted", "text-subtle", "accent-text"] as const) {
      expect(luminance(vars[role]!), `${id} ${role} brighter than canvas`).toBeGreaterThan(canvasLum);
      expect(contrastRatio(vars[role]!, vars.canvas!), `${id} preview ${role} / canvas`).toBeGreaterThanOrEqual(4.5);
    }
    // Metadata バッジ（--editing 背景上の --text-muted）とコードブロック（--sidebar 背景上の各色）
    expect(contrastRatio(vars["text-muted"]!, vars.editing!), `${id} preview meta / editing`).toBeGreaterThanOrEqual(
      4.5,
    );
    expect(contrastRatio(vars["text-prose"]!, vars.sidebar!), `${id} preview code / sidebar`).toBeGreaterThanOrEqual(
      4.5,
    );
    for (const role of ["code-keyword", "code-string", "code-number", "code-comment", "code-entity"] as const) {
      expect(contrastRatio(shared[role]!, vars.sidebar!), `${id} preview ${role} / sidebar`).toBeGreaterThanOrEqual(
        4.5,
      );
    }
  }
});

it("PDF の紙面はダークの別配色でも Mist のライトを使う", () => {
  root.dataset.theme = "dark";
  root.dataset.palette = "clay";
  const sheet = document.createElement("div");
  sheet.dataset.theme = "light";
  document.body.append(sheet);
  expect(getComputedStyle(sheet).getPropertyValue("--canvas").trim()).toBe("#fdfefb");
  sheet.remove();
});

/*
 * フォーカスモード（ADR-034 / AC-Q-5）。薄めた行は editor.css で --text-subtle に置き換える。
 * 薄めた文字が読めること（4.5:1 以上）と、本文より薄く見えること（コントラストが本文の 1/1.4 以下）を
 * 全配色・明暗で数値で確かめる。CSS が別の色へ変わったら、ここで気づけるよう CSS も読む。
 */
it.each(["light", "dark"])("%s の全配色で、フォーカスモードの薄めた文字が読めて、本文より薄い", (theme) => {
  const editorCss = readFileSync("src/features/editor/editor.css", "utf8");
  const rule = /\.cm-line\.cm-focus-dim \*::after \{([^}]*)\}/.exec(editorCss)?.[1] ?? "";
  expect(rule).toContain("color: var(--text-subtle)");

  root.dataset.theme = theme;
  for (const { id } of PALETTES) {
    root.dataset.palette = id;
    const css = getComputedStyle(root);
    const color = (role: string) => css.getPropertyValue("--" + role).trim();
    const ratio = (ink: string, paper: string) => {
      const a = luminance(color(ink)) + 0.05;
      const b = luminance(color(paper)) + 0.05;
      return Math.max(a / b, b / a);
    };
    for (const paper of ["canvas", "editing"]) {
      const dimmed = ratio("text-subtle", paper);
      expect(dimmed, `${id}: 薄めた文字 / ${paper}`).toBeGreaterThanOrEqual(4.5);
      expect(ratio("text-prose", paper) / dimmed, `${id}: 本文との差 / ${paper}`).toBeGreaterThanOrEqual(1.4);
    }
  }
});

/*
 * 競合時の差分の色（ADR-038 §2 / AC-R-7）。全配色で共有する背景の上で、全配色の文字色が 4.5:1 以上。
 * Accent を大面積に使わない: Accent と同じ色にせず、低彩度（RGB の最大と最小の差が小さい）に抑える。
 */
const DIFF_BACKGROUNDS = ["diff-mine-bg", "diff-mine-mark", "diff-theirs-bg", "diff-theirs-mark"] as const;

it.each(["light", "dark"] as const)("AC-R-7: %s の全配色で、差分の背景の上の文字が 4.5:1 以上で、Accent を使わない", (theme) => {
  const shared = parsedSharedVars(theme);
  const chroma = (hex: string) => {
    const channels = [1, 3, 5].map((o) => parseInt(hex.slice(o, o + 2), 16));
    return Math.max(...channels) - Math.min(...channels);
  };
  for (const bg of DIFF_BACKGROUNDS) {
    expect(shared[bg], `${theme} tokens.css --${bg}`).toMatch(/^#[0-9a-f]{6}$/);
    expect(chroma(shared[bg]!), `${theme} --${bg} は低彩度`).toBeLessThanOrEqual(48);
  }
  // 自分と外部は見分けられる（同じ色にしない）。行と文字の強調も別の色。
  expect(new Set(DIFF_BACKGROUNDS.map((bg) => shared[bg])).size).toBe(DIFF_BACKGROUNDS.length);

  root.dataset.theme = theme;
  for (const { id } of PALETTES) {
    const parsed = parsedPaletteVars(id, theme);
    root.dataset.palette = id;
    const css = getComputedStyle(root);
    for (const bg of DIFF_BACKGROUNDS) {
      expect(css.getPropertyValue("--" + bg).trim().toLowerCase(), `${theme} ${id}: --${bg} が効く`).toBe(shared[bg]);
      expect(shared[bg], `${theme} ${id}: --${bg} は Accent ではない`).not.toBe(parsed.accent);
      expect(shared[bg]).not.toBe(parsed["accent-text"]);
      expect(shared[bg], `${theme} ${id}: --${bg} は canvas と見分けられる`).not.toBe(parsed.canvas);
      for (const fg of ["text-primary", "text-prose", "text-secondary", "text-muted", "text-subtle"] as const) {
        expect(
          contrastRatio(parsed[fg]!, shared[bg]!),
          `${theme} ${id}: ${fg}(${parsed[fg]}) / ${bg}(${shared[bg]})`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  }
});
