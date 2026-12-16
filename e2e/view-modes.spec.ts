/** Write / Split / Read の切り替え（acceptance-criteria.md D）。 */
import { expect, test } from "./fixtures";

test("AC-D-1 AC-D-5 AC-D-6: タブで Write（Live）/ Split / Read を切り替えられる", async ({ app, page }) => {
  const editorPane = page.locator(".editor-pane");
  const previewPane = page.locator(".preview-pane");

  await expect(app.viewTab("Live")).toHaveAttribute("aria-selected", "true");
  await expect(editorPane).toBeVisible();
  await expect(previewPane).toBeHidden();

  await app.viewTab("Split").click();
  await expect(app.viewTab("Split")).toHaveAttribute("aria-selected", "true");
  await expect(editorPane).toBeVisible();
  await expect(previewPane).toBeVisible();
  await expect(previewPane.getByRole("heading", { level: 1, name: "Designing quieter software" })).toBeVisible();

  await app.viewTab("Read").click();
  await expect(app.viewTab("Read")).toHaveAttribute("aria-selected", "true");
  await expect(editorPane).toBeHidden();
  await expect(previewPane).toBeVisible();
});

test("AC-D-1 AC-D-5 AC-D-6 AC-L-7: Ctrl+1 / Ctrl+2 / Ctrl+3 でも切り替えられる", async ({ app, page }) => {
  await app.editor.click();
  await page.keyboard.press("Control+2");
  await expect(app.viewTab("Split")).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Control+3");
  await expect(app.viewTab("Read")).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Control+1");
  await expect(app.viewTab("Live")).toHaveAttribute("aria-selected", "true");
});

test("AC-D-10: 表示を切り替えても編集中の本文が消えない", async ({ app, page }) => {
  await app.openNote("scratch.md");
  await app.focusEditorEnd();
  await page.keyboard.type("survives view switch");

  await app.viewTab("Read").click();
  await expect(app.preview).toContainText("survives view switch");
  await app.viewTab("Split").click();
  await expect(app.editor).toContainText("survives view switch");
  await app.viewTab("Live").click();
  await expect(app.editor).toContainText("survives view switch");
});

test("AC-E-11 AC-G-15: Preview に PREVIEW ラベルと Raw YAML を出さない", async ({ app }) => {
  await app.viewTab("Read").click();
  await expect(app.preview).toBeVisible();
  await expect(app.preview).not.toContainText("PREVIEW");
  await expect(app.preview).not.toContainText("status: draft");
  await expect(app.preview).not.toContainText("---");
});

test("AC-D-6: Read の本文幅は 860px（#33）", async ({ app }) => {
  await app.viewTab("Read").click();
  await expect(app.preview).toBeVisible();
  const width = await app.preview.evaluate((el) => el.getBoundingClientRect().width);
  expect(Math.round(width)).toBe(860);
});
