/** Ctrl+K のコマンドパレット（U-029。acceptance-criteria.md L「Keyboard shortcut」）。 */
import { expect, pauseClock, test } from "./fixtures";

test("AC-L-7: Ctrl+K で開き、Esc で閉じる", async ({ app, page }) => {
  await app.editor.click();
  await page.keyboard.press("Control+K");
  await expect(app.palette).toBeVisible();
  await expect(app.palette.getByRole("textbox")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(app.palette).toHaveCount(0);
});

test("AC-L-7: コマンドを絞り込んで Enter で実行する", async ({ app, page }) => {
  await app.editor.click();
  await page.keyboard.press("Control+K");
  await app.palette.getByRole("textbox").fill("Split");
  await expect(app.palette.getByRole("option").first()).toContainText("Split");
  await page.keyboard.press("Enter");
  await expect(app.palette).toHaveCount(0);
  await expect(app.viewTab("Split")).toHaveAttribute("aria-selected", "true");
});

test("AC-L-7: ファイル名で絞り込んでノートを開く", async ({ app, page }) => {
  await page.getByRole("button", { name: "コマンドパレット" }).click();
  await expect(app.palette).toBeVisible();
  await app.palette.getByRole("textbox").fill("editor-princ");
  await app.palette.getByRole("option", { name: /editor-principles/ }).click();
  await expect(app.palette).toHaveCount(0);
  await expect(app.breadcrumb).toContainText("editor-principles.md");
  await expect(app.editor).toContainText("Quiet by default.");
});

test("AC-L-7: 一致しないときは空の案内を出す", async ({ app, page }) => {
  await app.editor.click();
  await page.keyboard.press("Control+K");
  await app.palette.getByRole("textbox").fill("zzzz-no-such-command");
  await expect(app.palette).toContainText("一致するものがありません");
});

test("AC-C-27: コマンドパレットから「文字数と読了時間」を実行すると Toast で一時表示され、常設 UI を増やさない", async ({
  app,
  page,
}) => {
  await pauseClock(page);
  // ふだんの画面には読了時間の常設 UI やボタンを出さない。
  await expect(page.locator(".statusbar")).not.toContainText("読了");
  await expect(page.getByRole("button", { name: /文字数と読了時間|読了/ })).toHaveCount(0);

  // Front Matter 付き文書で全文の文字数・読了目安を表示する（StatusBar と同じ文字数 = Front Matter 除外）。
  const statusText = (await page.locator(".statusbar .status-button").textContent())?.trim() ?? "";
  const match = statusText.match(/^(\d+) 文字$/);
  expect(match).not.toBeNull();
  const formattedChars = Number(match![1]).toLocaleString("ja-JP");

  await app.editor.click();
  await page.keyboard.press("Control+K");
  await app.palette.getByRole("textbox").fill("文字数と読了時間");
  await expect(app.palette.getByRole("option").first()).toContainText("文字数と読了時間");
  await page.keyboard.press("Enter");

  await expect(app.palette).toHaveCount(0);
  await expect(app.toast).toContainText(`${formattedChars} 文字 · 読了目安`);
  await expect(app.toast).toContainText("分");
  await expect(app.dirtyDot).toHaveCount(0);

  // 選択範囲があるときは全文ではなく選択範囲だけを対象にする。
  await app.openNote("scratch.md");
  await app.replaceBody(`こんにちは世界\n\n${"あ".repeat(500)}`);
  await page.keyboard.press("Control+Home");
  await page.keyboard.press("Shift+End");

  await page.keyboard.press("Control+K");
  await app.palette.getByRole("textbox").fill("文字数と読了時間");
  await expect(app.palette.getByRole("option").first()).toContainText("文字数と読了時間");
  await page.keyboard.press("Enter");

  await expect(app.toast).toContainText("選択範囲: 7 文字 · 読了目安 1 分未満");

  // 一時的な通知であり、3 秒で自動で消える。途中の自動保存で描画し直しても数え直さない（U-026）。
  await expect(app.dirtyDot).toHaveCount(1);
  await page.clock.runFor(2999);
  await expect(app.dirtyDot).toHaveCount(0);
  await expect(app.toast).toHaveCount(1);
  await page.clock.runFor(1);
  await expect(app.toast).toHaveCount(0);
  await expect(page.locator(".statusbar")).not.toContainText("読了");
});

/**
 * 遅延読み込みの画面を初めて開いた直後の入力（docs/knowledge/lazy-loading-entry-budget.md）。
 *
 * パレットは起動して手が空いたら先読みする。先読みが済んでいれば、開くキーと同じ描画で
 * 入力欄がフォーカスを取るので、続けて打った文字や IME の変換が本文へ入らない。
 */
async function waitForPalettePreload(page: import("@playwright/test").Page) {
  // App の先読み（preloadWhenIdle）が済むと User Timing の mark が残る。
  await page.waitForFunction(
    () => performance.getEntriesByName("quiet:preloaded:app").length > 0,
  );
}

test("初めて開いたコマンドパレットで、開いた直後に打った文字を本文へ取りこぼさない", async ({
  app,
  page,
}) => {
  await app.editor.click();
  await waitForPalettePreload(page);

  await page.keyboard.press("Control+K");
  await page.keyboard.type("Split");

  await expect(app.palette.getByRole("textbox")).toHaveValue("Split");
  // 本文の textContent はフォーカスの有無や装飾の読み込みで記号の見せ方が変わり、前後比較だと揺れる。
  // 確かめたいのは「打った文字が本文へ入らないこと」なので、その文字列が無いことを見る。
  await expect(app.editor).not.toContainText("Split");
});

test("初めて開いたコマンドパレットで、開いた直後の IME の変換を本文へ取りこぼさない", async ({
  app,
  page,
}) => {
  await app.editor.click();
  await waitForPalettePreload(page);

  await page.keyboard.press("Control+K");
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.imeSetComposition", { text: "せってい", selectionStart: 4, selectionEnd: 4 });
  await cdp.send("Input.insertText", { text: "設定" });

  await expect(app.palette.getByRole("textbox")).toHaveValue("設定");
  // 前後比較をしない理由は上のテストと同じ。
  await expect(app.editor).not.toContainText("設定");
  await expect(app.editor).not.toContainText("せってい");
});
