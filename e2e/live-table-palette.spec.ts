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
