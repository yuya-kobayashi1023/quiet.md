/** Astra の変更で増えた機能（ADR-030 Live / ADR-031 テーブル / ADR-032 配色）の流れ。 */
import { expect, test } from "./fixtures";

test("AC-D-1 AC-D-4: 初期の編集方式は Live で、ソース編集へ切り替えても本文は変わらない（ADR-030）", async ({ app }) => {
  await expect(app.viewTab("Live")).toHaveAttribute("aria-selected", "true");
  await app.useSourceEditing();
  await expect(app.dirtyDot).toHaveCount(0);
  await expect(app.editor).toContainText("## One warm system");
});

test("AC-C-24: 右クリックからテーブルを挿入できる（ADR-031）", async ({ app, page }) => {
  await app.openNote("scratch.md");
  await app.focusEditorEnd();
  await app.editor.click({ button: "right" });
  await page.getByRole("menuitem", { name: "テーブルを挿入…" }).click();

  const dialog = page.getByRole("dialog", { name: "テーブルを挿入" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("textbox", { name: "見出し 1 列目" }).fill("Name");
  await dialog.getByRole("button", { name: "挿入", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(app.dirtyDot).toBeVisible();

  await app.viewTab("Read").click();
  await expect(app.preview.getByRole("table")).toBeVisible();
  await expect(app.preview.getByRole("columnheader", { name: "Name" })).toBeVisible();
});

test("AC-H-7: 設定の外観でカラーテーマを選ぶと即時に反映され、明暗の設定は変わらない（ADR-032）", async ({ page }) => {
  const html = page.locator("html");
  await page.goto("/");
  await expect(html).toHaveAttribute("data-palette", "mist");
  const theme = await html.getAttribute("data-theme");

  await page.getByRole("button", { name: "サイドバーを開く" }).click();
  await page.getByRole("button", { name: "設定" }).click();
  await page.getByRole("navigation", { name: "設定セクション" }).getByRole("button", { name: "外観" }).click();
  await page.getByRole("radio", { name: "Ocean" }).check();

  await expect(html).toHaveAttribute("data-palette", "ocean");
  await expect(html).toHaveAttribute("data-theme", theme ?? "");
});

test("AC-C-28: コマンドパレットと右クリックの「表を整形」で表だけを桁揃えし、表の外では出ず Toast も増やさない", async ({
  app,
  page,
}) => {
  await app.openNote("scratch.md");
  await app.useSourceEditing();

  const rawTable = "項目 | 数\n:--|--:\nりんご | 12\nA | 3";
  const expected = [
    "| 項目   |  数 |",
    "| :----- | --: |",
    "| りんご |  12 |",
    "| A      |   3 |",
  ].join("\n");
  await app.replaceBody(`前文\n\n${rawTable}\n\n後文`);

  // 表の外（先頭行）ではコマンドパレットにも右クリックにも「表を整形」が出ない。
  await app.editor.locator(".cm-line", { hasText: "前文" }).click();
  await page.keyboard.press("Control+K");
  await app.palette.getByRole("textbox").fill("表を整形");
  await expect(app.palette).toContainText("一致するものがありません");
  await page.keyboard.press("Escape");

  // カーソルを表の中へ移動すると、コマンドパレットに「表を整形」が出て桁揃えできる。
  await app.editor.locator(".cm-line", { hasText: "項目 | 数" }).click();
  await page.keyboard.press("Control+K");
  await app.palette.getByRole("textbox").fill("表を整形");
  await expect(app.palette.getByRole("option").first()).toContainText("表を整形");
  await page.keyboard.press("Enter");

  await expect(app.palette).toHaveCount(0);
  await expect(app.toast).toHaveCount(0);
  const formattedText = await app.editor.evaluate((el) =>
    Array.from(el.querySelectorAll(".cm-line"), (line) => line.textContent ?? "").join("\n"),
  );
  expect(formattedText).toBe(`前文\n\n${expected}\n\n後文`);

  // 1 回の Ctrl+Z で元の原文へ戻る。
  await page.keyboard.press("Control+Z");
  const undoneText = await app.editor.evaluate((el) =>
    Array.from(el.querySelectorAll(".cm-line"), (line) => line.textContent ?? "").join("\n"),
  );
  expect(undoneText).toBe(`前文\n\n${rawTable}\n\n後文`);

  // 表の上を右クリックすると「表を整形」が出て同様に桁揃えできる。
  await app.editor.locator(".cm-line", { hasText: "りんご" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "表を整形" }).click();
  await expect(app.toast).toHaveCount(0);
  const reFormattedText = await app.editor.evaluate((el) =>
    Array.from(el.querySelectorAll(".cm-line"), (line) => line.textContent ?? "").join("\n"),
  );
  expect(reFormattedText).toBe(`前文\n\n${expected}\n\n後文`);
});
