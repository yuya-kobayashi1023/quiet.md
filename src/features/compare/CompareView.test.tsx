// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import CompareView from "./CompareView";
import { computeCompare } from "./compute-compare";

let host: HTMLElement;
let root: Root;
let editor: HTMLTextAreaElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // jsdom には Worker が無いので、1 フレーム後に UI thread で計算する経路になる。
  document.body.innerHTML = `<main class="workspace"><section class="pane editor-pane"><textarea></textarea></section><div id="host"></div></main>`;
  editor = document.querySelector("textarea")!;
  host = document.getElementById("host")!;
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

async function settle() {
  // 1 フレーム（requestAnimationFrame → setTimeout）と動的 import を待つ。
  for (let i = 0; i < 20 && host.querySelector(".compare-body[data-status=computing]"); i += 1) {
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
  }
}

function render(mine: string, theirs: string, onClose = vi.fn()) {
  act(() =>
    root.render(
      <CompareView mine={mine} theirs={theirs} heading="外部の版との差分" theirsLabel="外部" onClose={onClose} />,
    ),
  );
  return onClose;
}

it("AC-T-2 AC-T-3: 見出し行を先に出し、計算が終わったら か所 の数と 1 列の本文を出す", async () => {
  render("前\n吾輩は猫である。\n後", "前\n吾輩は犬である。\n後");
  expect(host.querySelector(".compare-title")?.textContent).toContain("差分を計算しています");
  await settle();
  expect(host.querySelector(".compare-title")?.textContent).toBe("外部の版との差分 · 1 か所");

  const mine = host.querySelector<HTMLElement>(".compare-line--mine")!;
  const theirs = host.querySelector<HTMLElement>(".compare-line--theirs")!;
  expect(mine.textContent).toBe("吾輩は猫である。");
  expect(mine.dataset.sign).toBe("−");
  expect(theirs.textContent).toBe("吾輩は犬である。");
  expect(theirs.dataset.sign).toBe("+");
  expect(theirs.dataset.label).toBe("外部");
  expect(host.querySelector(".compare-mark--mine")?.textContent).toBe("猫");
  expect(host.querySelector(".compare-mark--theirs")?.textContent).toBe("犬");
});

it("読み取り専用（本文を書き換えられない）", async () => {
  render("a", "b");
  await settle();
  const content = host.querySelector<HTMLElement>(".cm-content")!;
  expect(content.getAttribute("contenteditable")).toBe("false");
  expect(content.getAttribute("aria-readonly")).toBe("true");
});

it("AC-T-3: 違いの無い長い範囲は折りたたみ、押すと開く", async () => {
  const lines = Array.from({ length: 40 }, (_, i) => `行${i + 1}`);
  const changed = lines.map((l, i) => (i === 20 ? "変更" : l));
  render(lines.join("\n"), changed.join("\n"));
  await settle();
  const folds = host.querySelectorAll<HTMLButtonElement>(".compare-fold");
  expect([...folds].map((f) => f.textContent)).toEqual(["同じ内容の 17 行", "同じ内容の 16 行"]);
  act(() => folds[0]!.click());
  expect(host.querySelectorAll(".compare-fold")).toHaveLength(1);
});

it("違いが無ければ「違いはありません」", async () => {
  render("同じ", "同じ");
  await settle();
  expect(host.querySelector(".compare-title")?.textContent).toBe("外部の版との差分 · 違いはありません");
});

it("AC-R-5: 開くと下の画面を隠し、閉じると元に戻してフォーカスを返す", async () => {
  editor.focus();
  const onClose = render("a", "b");
  const workspace = document.querySelector(".workspace")!;
  expect(workspace.hasAttribute("data-comparing")).toBe(true);
  expect(document.activeElement).toBe(host.querySelector(".compare"));

  // Esc で閉じる（IME の変換中は閉じない）。
  const compare = host.querySelector(".compare")!;
  act(() => {
    compare.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, isComposing: true }));
  });
  expect(onClose).not.toHaveBeenCalled();
  act(() => {
    compare.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  expect(onClose).toHaveBeenCalledTimes(1);

  act(() => root.render(null));
  expect(workspace.hasAttribute("data-comparing")).toBe(false);
  // フォーカスは次のフレームで返す。
  await act(() => new Promise((resolve) => requestAnimationFrame(() => resolve(undefined))));
  expect(document.activeElement).toBe(editor);
});

it("閉じるボタン", () => {
  const onClose = render("a", "b");
  act(() => host.querySelector<HTMLButtonElement>(".compare-close")!.click());
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("開いた時点の 2 つの版で固定する（あとから props が変わっても作り直さない）", async () => {
  render("a", "b");
  await settle();
  render("x", "y");
  await settle();
  expect(host.querySelector(".compare-line--mine")?.textContent).toBe("a");
});

it("閉じたあとに計算が終わっても、結果を捨てる", async () => {
  const abort = new AbortController();
  const pending = computeCompare("a", "b", abort.signal);
  abort.abort();
  await expect(pending).rejects.toThrow();
});
