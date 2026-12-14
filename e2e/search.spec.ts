/** 文書内検索（U-025）と Workspace 全体検索（ADR-011）。acceptance-criteria.md C「Find」。 */
import { expect, test } from "./fixtures";

test("AC-C-6: Ctrl+F で文書内検索を開き、件数と移動が分かる", async ({ app, page }) => {
  await app.editor.click();
  await page.keyboard.press("Control+F");
  const find = page.getByRole("textbox", { name: "この文書内を検索" });
  await expect(find).toBeFocused();

  await find.fill("exist");
  const count = page.locator(".find-count");
  await expect(count).toHaveText("1/3");
  await page.keyboard.press("Enter");
  await expect(count).toHaveText("2/3");
  await page.keyboard.press("Shift+Enter");
  await expect(count).toHaveText("1/3");

  await find.fill("no-such-word");
  await expect(count).toHaveText("0件");

  await page.keyboard.press("Escape");
  await expect(find).toHaveCount(0);
});

test("AC-C-6: 大文字と小文字を区別できる", async ({ app, page }) => {
  await app.editor.click();
  await page.keyboard.press("Control+F");
  const find = page.getByRole("textbox", { name: "この文書内を検索" });
  await find.fill("preview");
  const count = page.locator(".find-count");
  await expect(count).toHaveText(/^1\/\d+$/);
  const insensitive = await count.textContent();
  await page.getByRole("button", { name: "大文字と小文字を区別" }).click();
  await expect(count).not.toHaveText(insensitive ?? "");
});

test("ADR-011: Ctrl+Shift+F で Workspace 全体を検索し、結果から文書を開く", async ({ app, page }) => {
  await app.editor.click();
  await page.keyboard.press("Control+Shift+F");
  const panel = page.getByRole("dialog", { name: "ワークスペース内を検索" });
  await expect(panel).toBeVisible();
  await panel.getByRole("textbox", { name: "ワークスペース内の本文を検索" }).fill("Nested folder");

  const group = panel.locator(".search-group").filter({ hasText: "design.md" });
  await expect(group).toHaveCount(1);
  await expect(group.locator(".search-group-path")).toHaveText("docs/design.md");
  await group.locator(".search-hit-preview").first().click();

  await expect(panel).toHaveCount(0);
  await expect(app.breadcrumb).toContainText("design.md");
  await expect(app.editor).toContainText("Nested folder sample.");
});

test("ADR-011: 既定で Archive も検索し、チェックを外すと対象から外れる", async ({ app, page }) => {
  await app.editor.click();
  await page.keyboard.press("Control+Shift+F");
  const panel = page.getByRole("dialog", { name: "ワークスペース内を検索" });
  const archive = panel.getByRole("checkbox", { name: "アーカイブを含む" });
  await expect(archive).toBeChecked();
  await panel.getByRole("textbox", { name: "ワークスペース内の本文を検索" }).fill("Old note");

  const group = panel.locator(".search-group").filter({ hasText: "2026-archive-sample.md" });
  await expect(group).toHaveCount(1);
  // 読み上げでも Archive 済みと分かる（色やアイコンの形だけに頼らない）。
  await expect(group.getByRole("img", { name: "アーカイブ済み" })).toBeVisible();

  await archive.uncheck();
  await expect(panel.locator(".search-all-status")).toContainText("一致なし");
  await expect(panel.locator(".search-group")).toHaveCount(0);
});
