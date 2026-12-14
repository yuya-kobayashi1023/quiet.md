/** Ctrl+K のコマンドパレット（U-029。acceptance-criteria.md L「Keyboard shortcut」）。 */
import { expect, test } from "./fixtures";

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
