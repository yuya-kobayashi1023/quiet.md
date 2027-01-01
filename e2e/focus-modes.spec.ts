/**
 * フォーカスモード・タイプライターモード・集中表示（ADR-034 / acceptance-criteria.md Q）。
 *
 * 再起動後も設定が残ること（AC-Q-13）は、ブラウザ版の IO がメモリなのでここでは見ない。
 * 単体テスト（settings-service/theme.test.ts）が保存と復元を確かめる。
 */
import type { Page } from "@playwright/test";
import { expect, pauseClock, test, type QuietApp } from "./fixtures";

const dimmedLines = (page: Page) => page.locator(".cm-line.cm-focus-dim");

async function runCommand(app: QuietApp, page: Page, label: string) {
  // Editor をクリックするとカーソルが動くので、キーだけで開く。
  await page.keyboard.press("Control+K");
  await app.palette.getByRole("textbox").fill(label);
  await app.palette.getByRole("option", { name: new RegExp(label) }).first().click();
  await expect(app.palette).toHaveCount(0);
}

async function openEditorSettings(page: Page) {
  await page.keyboard.press("Control+,");
  const dialog = page.getByRole("dialog", { name: "設定" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "エディタ", exact: true }).click();
  return dialog;
}

/** 段落を n 個並べた本文。各段落は 1 行。 */
function paragraphs(n: number) {
  return Array.from({ length: n }, (_, i) => `段落 ${i + 1} の本文です。`).join("\n\n");
}

test("AC-Q-1: 3 つとも既定は off で、ふだんの画面にボタンを増やさない", async ({ app, page }) => {
  await app.editor.focus();
  await expect(dimmedLines(page)).toHaveCount(0);
  await expect(page.locator(".app")).not.toHaveAttribute("data-zen", /.*/);
  await expect(page.locator(".cm-editor.cm-typewriter")).toHaveCount(0);
  for (const name of ["フォーカスモード", "タイプライターモード", "集中表示"]) {
    await expect(page.getByRole("button", { name })).toHaveCount(0);
  }
  const dialog = await openEditorSettings(page);
  for (const name of ["フォーカスモード", "タイプライターモード", "集中表示"]) {
    await expect(dialog.getByRole("switch", { name })).toHaveAttribute("aria-checked", "false");
  }
});

test("AC-Q-2 AC-Q-4 AC-Q-14: コマンドパレットからフォーカスモードを切り替え、カーソルの段落以外を薄める。文書は変えない", async ({ app, page }) => {
  await pauseClock(page);
  await app.openNote("scratch.md");
  await app.replaceBody(paragraphs(4));
  await page.keyboard.press("Control+S");
  await expect(app.dirtyDot).toHaveCount(0);

  await runCommand(app, page, "フォーカスモードの切替");
  await expect(app.toast).toHaveCount(0);
  await expect(app.statusCue).toHaveCount(0);
  await expect(app.srStatus).toContainText("フォーカスモードをオンにしました");
  await expect(dimmedLines(page).first()).toBeVisible();

  const bright = page.locator(".cm-line:not(.cm-focus-dim)", { hasText: "段落 4" });
  await expect(bright).toHaveCount(1);
  await expect(page.locator(".cm-line.cm-focus-dim", { hasText: "段落 1" })).toHaveCount(1);

  // 薄めた行の色は --text-subtle（AC-Q-5 の数値は palettes.test.ts）。
  const [ink, subtle] = await page.evaluate(() => {
    const line = document.querySelector(".cm-line.cm-focus-dim")!;
    const probe = document.createElement("span");
    probe.style.color = "var(--text-subtle)";
    document.body.append(probe);
    const result = [getComputedStyle(line).color, getComputedStyle(probe).color];
    probe.remove();
    return result;
  });
  expect(ink).toBe(subtle);

  // カーソルを移すと追従する（クリックせずにフォーカスだけ戻す）。
  await app.editor.focus();
  await page.keyboard.press("Control+Home");
  await expect(page.locator(".cm-line:not(.cm-focus-dim)", { hasText: "段落 1" })).toHaveCount(1);
  await expect(page.locator(".cm-line.cm-focus-dim", { hasText: "段落 4" })).toHaveCount(1);

  // 表示だけの機能。切り替えても文書は Dirty にならない。
  await runCommand(app, page, "フォーカスモードの切替");
  await expect(dimmedLines(page)).toHaveCount(0);
  await expect(app.dirtyDot).toHaveCount(0);
});

test("AC-Q-2: 設定（エディタ › 集中して書く）からも個別に切り替えられる", async ({ app, page }) => {
  await app.editor.focus();
  const dialog = await openEditorSettings(page);
  await dialog.getByRole("switch", { name: "フォーカスモード" }).click();
  await expect(dialog.getByRole("switch", { name: "フォーカスモード" })).toHaveAttribute("aria-checked", "true");
  await expect(dialog.getByRole("switch", { name: "タイプライターモード" })).toHaveAttribute("aria-checked", "false");
  await expect(dialog).toContainText("設定を保存しました");
  await page.keyboard.press("Escape");
  await expect(dimmedLines(page).first()).toBeAttached();
  await expect(page.locator(".cm-editor.cm-typewriter")).toHaveCount(0);
});

test("AC-Q-3: F8 / F9 / Ctrl+Shift+. で切り替え、Toast を出さず静かに伝える（本文が変わらないときは Status bar 端に約 2 秒表示）", async ({ app, page }) => {
  await pauseClock(page);
  await app.editor.click();
  await page.keyboard.press("F8");
  await expect(app.toast).toHaveCount(0);
  await expect(app.statusCue).toHaveCount(0);
  await expect(app.srStatus).toContainText("フォーカスモードをオンにしました");
  await expect(dimmedLines(page).first()).toBeAttached();

  // タイプライターモードは次の入力まで本文が動かないので、Write でも Status bar 端に出す（#107）。
  await page.keyboard.press("F9");
  await expect(app.toast).toHaveCount(0);
  await expect(page.locator(".statusbar .status-cue")).toBeVisible();
  await expect(app.statusCue).toContainText("タイプライターモード オン");
  await expect(app.srStatus).toContainText("タイプライターモードをオンにしました");
  await expect(page.locator(".cm-editor.cm-typewriter")).toHaveCount(1);

  await page.keyboard.press("Control+Shift+Period");
  await expect(app.toast).toHaveCount(0);
  await expect(app.srStatus).toContainText("集中表示をオンにしました");
  await expect(page.locator(".app")).toHaveAttribute("data-zen", "true");

  await page.keyboard.press("F8");
  await expect(dimmedLines(page)).toHaveCount(0);
  await page.keyboard.press("F9");
  await expect(page.locator(".cm-editor.cm-typewriter")).toHaveCount(0);
  await page.keyboard.press("Control+Shift+Period");
  await expect(page.locator(".app")).not.toHaveAttribute("data-zen", /.*/);

  // Read モード中など本文の見た目が変わらない切替に限り、Status bar 端に約 2 秒間だけ静かに表示する（ADR-036 方針 2）。
  await app.viewTab("Read").click();
  await expect(app.preview).toBeVisible();
  await page.keyboard.press("F8");
  await expect(app.toast).toHaveCount(0);
  await expect(app.statusCue).toBeVisible();
  await expect(app.statusCue).toContainText("フォーカスモード オン");
  await expect(app.srStatus).toContainText("フォーカスモードをオンにしました");
  await page.clock.runFor(1999);
  await expect(app.statusCue).toBeVisible();
  await page.clock.runFor(1);
  await expect(app.statusCue).toHaveCount(0);

  // Read + 集中表示（Status bar 非表示）でも Top bar 端へ表示され、F8 / F9 の切替が見える。
  await page.keyboard.press("Control+Shift+Period");
  await expect(page.locator(".app")).toHaveAttribute("data-zen", "true");
  await expect(page.locator(".statusbar")).toBeHidden();
  await page.keyboard.press("F8");
  await expect(app.toast).toHaveCount(0);
  await expect(page.locator(".topbar .status-cue")).toBeVisible();
  await expect(app.statusCue).toContainText("フォーカスモード オフ");
  await expect(app.srStatus).toContainText("フォーカスモードをオフにしました");
  await page.keyboard.press("F9");
  await expect(app.toast).toHaveCount(0);
  await expect(page.locator(".topbar .status-cue")).toBeVisible();
  await expect(app.statusCue).toContainText("タイプライターモード オン");
  await expect(app.srStatus).toContainText("タイプライターモードをオンにしました");
  await page.clock.runFor(1999);
  await expect(app.statusCue).toBeVisible();
  await page.clock.runFor(1);
  await expect(app.statusCue).toHaveCount(0);
});

test("AC-Q-6: 検索ヒット（選択範囲）の行は薄めない", async ({ app, page }) => {
  await app.openNote("scratch.md");
  await app.replaceBody(paragraphs(3));
  await page.keyboard.press("F8");
  await expect(page.locator(".cm-line.cm-focus-dim", { hasText: "段落 1" })).toHaveCount(1);
  // Find bar はヒットを選択範囲として示す。
  await page.keyboard.press("Control+F");
  await page.getByRole("search").getByRole("textbox").first().fill("段落 1");
  await expect(page.locator(".cm-line:not(.cm-focus-dim)", { hasText: "段落 1" })).toHaveCount(1);
  await expect(page.locator(".cm-line.cm-focus-dim", { hasText: "段落 3" })).toHaveCount(1);
});

test("AC-Q-7: タイプライターモードでは、キーボードで動いた行が編集ペインの縦中央付近に来る", async ({ app, page }) => {
  await app.openNote("scratch.md");
  await app.replaceBody(paragraphs(60));
  await page.keyboard.press("F9");
  await page.keyboard.press("Control+Home");
  for (let i = 0; i < 40; i++) await page.keyboard.press("ArrowDown");

  const pane = page.locator(".editor-pane");
  const cursor = page.locator(".cm-cursor-primary");
  await expect(async () => {
    const paneBox = (await pane.boundingBox())!;
    const cursorBox = (await cursor.boundingBox())!;
    const offset = cursorBox.y + cursorBox.height / 2 - (paneBox.y + paneBox.height / 2);
    expect(Math.abs(offset)).toBeLessThan(40);
  }).toPass();

  // クリックでは動かさない。
  const before = await pane.evaluate((el) => el.scrollTop);
  await page.locator(".cm-line", { hasText: "段落 25 の" }).click();
  expect(await pane.evaluate((el) => el.scrollTop)).toBe(before);
});

test("AC-Q-8: IME の変換中はスクロールも薄める範囲も変えず、確定した文字が入る", async ({ app, page }) => {
  await app.openNote("scratch.md");
  await app.replaceBody(paragraphs(60));
  await page.keyboard.press("F8");
  await page.keyboard.press("F9");
  await page.keyboard.press("Control+Home");
  for (let i = 0; i < 30; i++) await page.keyboard.press("ArrowDown");
  await page.keyboard.press("End");

  const pane = page.locator(".editor-pane");
  const dimmedBefore = await dimmedLines(page).count();
  const scrollBefore = await pane.evaluate((el) => el.scrollTop);

  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.imeSetComposition", { text: "かんじ", selectionStart: 3, selectionEnd: 3 });
  await expect(app.editor).toContainText("かんじ");
  // 変換中の F8 / F9 を拾わないことは shortcuts.test.ts（AC-Q-9）。実機の MS-IME での確認は手動（ADR-034）。
  expect(await dimmedLines(page).count()).toBe(dimmedBefore);
  expect(await pane.evaluate((el) => el.scrollTop)).toBe(scrollBefore);

  await cdp.send("Input.insertText", { text: "漢字" });
  await expect(app.editor).toContainText("段落 16 の本文です。漢字");
  await expect(app.editor).not.toContainText("かんじ");
  // 確定後も、確定した行は薄めない。
  await expect(page.locator(".cm-line:not(.cm-focus-dim)", { hasText: "漢字" })).toHaveCount(1);
});

test("AC-Q-9 AC-Q-8: IME 変換中の F8・F9・Enter でモード切替も preventDefault も起きず、確定で文字欠落や余分な改行が入らない", async ({
  app,
  page,
}) => {
  await app.openNote("scratch.md");
  await app.replaceBody("段落 1\n\n- 項目A");
  await app.focusEditorEnd();

  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.imeSetComposition", { text: "かんじ", selectionStart: 3, selectionEnd: 3 });
  await expect(app.editor).toContainText("- 項目Aかんじ");

  await page.evaluate(() => {
    const w = window as unknown as { __imeKeyEvents?: Array<{ key: string; prevented: boolean }> };
    w.__imeKeyEvents = [];
    window.addEventListener("keydown", (event) => {
      w.__imeKeyEvents?.push({ key: event.key, prevented: event.defaultPrevented });
    });
  });

  // 変換中の F8 / F9 をアプリが拾わず preventDefault もしない。
  await page.keyboard.press("F8");
  await page.keyboard.press("F9");
  const realKeyEvents = await page.evaluate(
    () => (window as unknown as { __imeKeyEvents: Array<{ key: string; prevented: boolean }> }).__imeKeyEvents,
  );
  expect(realKeyEvents.filter((e) => e.key === "F8" || e.key === "F9")).toEqual([
    { key: "F8", prevented: false },
    { key: "F9", prevented: false },
  ]);

  // isComposing / keyCode 229 の合成 keydown（F8 / F9 / Enter）も横取り・preventDefault しない。
  const syntheticResults = await page.evaluate(() => {
    const target = document.querySelector<HTMLElement>('.cm-content[contenteditable="true"]')!;
    const out: Array<{ label: string; prevented: boolean }> = [];
    for (const [label, init] of [
      ["isComposing:F8", { key: "F8", isComposing: true }],
      ["isComposing:F9", { key: "F9", isComposing: true }],
      ["isComposing:Enter", { key: "Enter", isComposing: true }],
      ["keyCode229:F8", { key: "F8", keyCode: 229 }],
      ["keyCode229:F9", { key: "F9", keyCode: 229 }],
      ["keyCode229:Enter", { key: "Enter", keyCode: 229 }],
    ] as const) {
      const ev = new KeyboardEvent("keydown", {
        key: init.key,
        bubbles: true,
        cancelable: true,
        isComposing: "isComposing" in init ? init.isComposing : false,
      });
      if ("keyCode" in init) Object.defineProperty(ev, "keyCode", { value: init.keyCode });
      target.dispatchEvent(ev);
      out.push({ label, prevented: ev.defaultPrevented });
    }
    return out;
  });

  for (const result of syntheticResults) {
    expect(result.prevented, result.label).toBe(false);
  }

  await expect(dimmedLines(page)).toHaveCount(0);
  await expect(page.locator(".cm-editor.cm-typewriter")).toHaveCount(0);

  // 確定後に文字欠落や余分な改行・リスト継続が入らないこと。
  await cdp.send("Input.insertText", { text: "漢字" });
  await expect(page.locator(".cm-line")).toHaveCount(3);
  await expect(page.locator(".cm-line").last()).toHaveText("- 項目A漢字");
  await expect(app.editor).not.toContainText("かんじ");

  // 対照: 確定後は F8 / F9 が通常どおりモードを切り替える。
  await page.keyboard.press("F8");
  await expect(dimmedLines(page).first()).toBeAttached();
  await page.keyboard.press("F9");
  await expect(page.locator(".cm-editor.cm-typewriter")).toHaveCount(1);
});

test("AC-Q-10: 集中表示はサイドバー（レールも）とステータスバーを隠し、トップバーは残す", async ({ app, page }) => {
  await runCommand(app, page, "集中表示の切替");
  await expect(page.locator("aside.sidebar")).toBeHidden();
  await expect(page.locator(".statusbar")).toBeHidden();
  await expect(page.getByRole("tablist", { name: "表示モード" })).toBeVisible();
  await expect(app.editor).toBeVisible();

  // パレットからの解除は、保存していた開閉状態（ここでは一覧まで開いた状態）へ戻す。
  await runCommand(app, page, "集中表示の切替");
  await expect(app.tree).toBeVisible();
  await expect(page.locator(".statusbar")).toBeVisible();
});

test("AC-Q-11: 集中表示中の Ctrl+B は集中表示を解き、折りたたんでいてもサイドバーを一覧まで開く", async ({ app, page }) => {
  await app.editor.click();
  await page.keyboard.press("Control+B");
  await expect(page.locator(".app")).toHaveAttribute("data-sidebar", "collapsed");

  // Ctrl+Shift+. での解除は折りたたみのまま戻す。
  await page.keyboard.press("Control+Shift+Period");
  await expect(page.locator("aside.sidebar")).toBeHidden();
  await page.keyboard.press("Control+Shift+Period");
  await expect(page.locator(".app")).toHaveAttribute("data-sidebar", "collapsed");
  await expect(page.locator("aside.sidebar")).toBeVisible();

  await page.keyboard.press("Control+Shift+Period");
  await page.keyboard.press("Control+B");
  await expect(page.locator(".app")).not.toHaveAttribute("data-zen", /.*/);
  await expect(page.locator(".app")).toHaveAttribute("data-sidebar", "expanded");
  await expect(app.tree).toBeVisible();
});

test("AC-Q-12: Split では編集ペインだけを薄め、Read では効かない", async ({ app, page }) => {
  await app.editor.click();
  await page.keyboard.press("F8");
  await app.viewTab("Split").click();
  await expect(dimmedLines(page).first()).toBeAttached();
  await expect(page.locator(".preview-pane .cm-focus-dim")).toHaveCount(0);
  const subtle = await page.evaluate(() => {
    const probe = document.createElement("span");
    probe.style.color = "var(--text-subtle)";
    document.body.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  });
  const previewInk = await app.preview.locator("p").first().evaluate((el) => getComputedStyle(el).color);
  expect(previewInk).not.toBe(subtle);

  await app.viewTab("Read").click();
  await expect(page.locator(".editor-pane")).toBeHidden();
  await expect(app.preview).toBeVisible();
});
