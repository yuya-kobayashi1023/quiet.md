/**
 * Archive（U-005 / ADR-023 / U-026）とピン止め（ADR-020）。
 * acceptance-criteria.md B / N。
 */
import { expect, pauseClock, test } from "./fixtures";

test("AC-B-2 AC-B-23: Archive 区分は既定で閉じており、見出しで開閉する", async ({ app }) => {
  await expect(app.archiveToggle).toHaveAttribute("aria-expanded", "false");
  await expect(app.archiveRow("2026-archive-sample.md")).toHaveCount(0);

  await app.archiveToggle.click();
  await expect(app.archiveToggle).toHaveAttribute("aria-expanded", "true");
  await expect(app.archiveRow("2026-archive-sample.md")).toBeVisible();

  await app.archiveToggle.click();
  await expect(app.archiveRow("2026-archive-sample.md")).toHaveCount(0);
});

test("AC-N-8 AC-N-9 AC-L-5: Context menu から Archive すると行が移り、Toast の元に戻すで戻る", async ({ app, page }) => {
  await pauseClock(page);
  await app.noteRow("scratch.md").click({ button: "right" });
  await page.getByRole("menuitem", { name: "アーカイブ", exact: true }).click();

  await expect(app.noteRow("scratch.md")).toHaveCount(0);
  await app.archiveToggle.click();
  await expect(app.archiveRow("scratch.md")).toBeVisible();

  const toast = page.locator(".toast");
  await expect(toast).toBeVisible();
  await toast.getByRole("button", { name: "元に戻す" }).click();

  await expect(app.noteRow("scratch.md")).toBeVisible();
  await expect(app.archiveRow("scratch.md")).toHaveCount(0);
});

test("AC-N-10: Archive 区分から Restore できる", async ({ app, page }) => {
  await pauseClock(page);
  await app.archiveToggle.click();
  await app.archiveRow("2026-archive-sample.md").click({ button: "right" });
  await page.getByRole("menuitem", { name: "アーカイブから戻す" }).click();

  await expect(app.noteRow("2026-archive-sample.md")).toBeVisible();
  await expect(app.archiveRow("2026-archive-sample.md")).toHaveCount(0);
  await expect(app.toast).toHaveCount(0);
  await expect(app.srStatus).toContainText("2026-archive-sample.md を戻しました");
});

test("AC-B-24: Archive 内のノートを開くと Archive 区分が開いたまま、その文書が表示される", async ({ app, page }) => {
  await page.keyboard.press("Control+K");
  await app.palette.getByRole("textbox").fill("2026-archive");
  await app.palette.getByRole("option", { name: /2026-archive-sample/ }).click();
  await expect(app.breadcrumb).toContainText("2026-archive-sample.md");
  await expect(app.archiveToggle).toHaveAttribute("aria-expanded", "true");
  await expect(app.archiveRow("2026-archive-sample.md")).toHaveAttribute("aria-current", "true");

  // その後は手動で閉じられる。
  await app.archiveToggle.click();
  await expect(app.archiveToggle).toHaveAttribute("aria-expanded", "false");
});

test("ADR-020: ピン止めすると区分の先頭へ寄り、外すと元の位置へ戻る", async ({ app, page }) => {
  await pauseClock(page);
  const fileLabels = app.notesSection.locator(".tree-row--file .tree-label");
  const before = await fileLabels.allTextContents();
  expect(before.at(-1)).toBe("editor-principles.md");

  await app.noteRow("editor-principles.md").click({ button: "right" });
  await page.getByRole("menuitem", { name: "ピン止め", exact: true }).click();
  await expect(app.noteRow("editor-principles.md").locator(".tree-pin")).toBeVisible();
  await expect(fileLabels.first()).toHaveText("editor-principles.md");
  await expect(app.toast).toHaveCount(0);
  await expect(app.srStatus).toContainText("editor-principles.md をピン止めしました");

  await app.noteRow("editor-principles.md").click({ button: "right" });
  await page.getByRole("menuitem", { name: "ピン止めを外す" }).click();
  await expect(app.noteRow("editor-principles.md").locator(".tree-pin")).toHaveCount(0);
  await expect(fileLabels).toHaveText(before);
  await expect(app.toast).toHaveCount(0);
  await expect(app.srStatus).toContainText("editor-principles.md のピン止めを外しました");
});
