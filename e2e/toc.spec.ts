/** 目次（ADR-005。acceptance-criteria.md F）。 */
import { expect, test } from "./fixtures";

test("AC-F-1 AC-F-2 AC-F-3 AC-F-4: Top bar から開き、見出しから階層付きで作られる", async ({ app, page }) => {
  await expect(app.toc).toHaveCount(0);
  await page.getByRole("button", { name: "目次" }).click();
  await expect(app.toc).toBeVisible();

  const items = app.toc.locator(".toc-item");
  await expect(items).toHaveText(["Designing quieter software", "The interface is not the work", "One warm system"]);
  await expect(items.nth(0)).toHaveClass(/toc-item--1/);
  await expect(items.nth(1)).toHaveClass(/toc-item--2/);
});

test("AC-F-9: Esc で閉じる", async ({ app, page }) => {
  await page.getByRole("button", { name: "目次" }).click();
  await expect(app.toc).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(app.toc).toHaveCount(0);
});

test("AC-F-9: 外側のクリックで閉じる", async ({ app, page }) => {
  await page.getByRole("button", { name: "目次" }).click();
  await expect(app.toc).toBeVisible();
  await app.titleInput.click();
  await expect(app.toc).toHaveCount(0);
});

test("AC-F-6: 項目を押すと Editor のその見出しへカーソルが移る", async ({ app, page }) => {
  await page.getByRole("button", { name: "目次" }).click();
  await app.toc.getByRole("button", { name: "One warm system" }).click();
  await expect(app.toc).toHaveCount(0);
  await expect(page.getByRole("contentinfo")).toContainText("Col 1");
  await page.keyboard.type("X");
  // 本文へ focus が戻り、見出し行の先頭から続けて書ける。
  await expect(app.editor).toBeFocused();
  await expect(app.editor).toContainText("X## One warm system");
});

test("AC-F-7: Read では Preview の見出しへ移る", async ({ app, page }) => {
  await app.viewTab("Read").click();
  await page.getByRole("button", { name: "目次" }).click();
  await app.toc.getByRole("button", { name: "One warm system" }).click();
  await expect(app.toc).toHaveCount(0);
  await expect(app.preview.getByRole("heading", { name: "One warm system" })).toBeInViewport();
});

test("AC-F-1: 見出しの無い文書では案内を出す", async ({ app, page }) => {
  await app.openNote("scratch.md");
  await page.getByRole("button", { name: "目次" }).click();
  await expect(app.toc).toContainText("Headings will appear here as you write.");
});
