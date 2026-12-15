// @vitest-environment jsdom
import { afterAll, beforeAll, expect, it } from "vitest";
import { PALETTES } from "@/services/settings-service";
import { readFileSync } from "node:fs";

const root = document.documentElement;
const style = document.createElement("style");

beforeAll(() => {
  const palettes = readFileSync("src/ui/tokens/palettes.css", "utf8");
  const tokens = readFileSync("src/ui/tokens/tokens.css", "utf8");
  style.textContent = palettes + tokens.replace(/@import[^;]+;/, "");
  document.head.append(style);
});

afterAll(() => {
  style.remove();
  delete root.dataset.theme;
  delete root.dataset.palette;
});

function luminance(hex: string) {
  const channel = (offset: number) => {
    const n = parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

it.each(["light", "dark"])("%s の全配色で見本と画面が一致し、小さな文字も 4.5:1 を満たす", (theme) => {
  root.dataset.theme = theme;
  const backgrounds = new Set<string>();
  for (const { id } of PALETTES) {
    root.dataset.palette = id;
    const css = getComputedStyle(root);
    const color = (role: string) => css.getPropertyValue("--" + role).trim();
    backgrounds.add(color("canvas"));
    const sample = document.createElement("div");
    sample.dataset.palette = id;
    document.body.append(sample);
    const preview = getComputedStyle(sample);
    for (const role of ["canvas", "desk", "rail", "mode", "selected", "accent"]) {
      expect(preview.getPropertyValue("--" + role).trim()).toBe(color(role));
    }
    sample.remove();

    const check = (ink: string, paper: string) => {
      const a = luminance(color(ink)) + 0.05;
      const b = luminance(color(paper)) + 0.05;
      expect(Math.max(a / b, b / a), `${id}: ${ink} / ${paper}`).toBeGreaterThanOrEqual(4.5);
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
        check(fg, bg);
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
        check(fg, bg);
      }
    }
    check("rail-ink", "rail");
    check("mode-ink", "mode");
    check("selection-text", "selection");
  }
  expect(backgrounds.size).toBe(PALETTES.length);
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
