/** Front Matter UI（acceptance-criteria.md G / ADR-002）。 */
import { expect, test } from "./fixtures";

test("AC-G-1 AC-G-2: Front Matter を認識し、閉じた状態で Metadata · N fields を出す", async ({ app: _app, page }) => {
  const summary = page.getByRole("button", { name: /^Metadata/ });
  await expect(summary).toHaveText(/Metadata\s*·\s*4 fields/);
  await expect(summary).toHaveAttribute("aria-expanded", "false");
});

test("AC-G-3 AC-G-5 AC-G-6 AC-G-7 AC-G-8: Fields に title / tags / status / created が出る", async ({ app: _app, page }) => {
  await page.getByRole("button", { name: /^Metadata/ }).click();
  await expect(page.getByRole("tab", { name: "Fields" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByLabel("title", { exact: true })).toHaveValue("Designing quieter software");
  await expect(page.getByLabel("tags", { exact: true })).toHaveValue("design, editor");
  await expect(page.getByLabel("status", { exact: true })).toHaveValue("draft");
  await expect(page.getByLabel("created", { exact: true })).toHaveValue("2026-09-04");
});

test("AC-G-4 AC-G-9: Fields の編集が Raw へ反映され、Title UI は変わらない", async ({ app, page }) => {
  await page.getByRole("button", { name: /^Metadata/ }).click();
  await page.getByLabel("status", { exact: true }).fill("published");

  await page.getByRole("tab", { name: "Raw" }).click();
  const raw = page.getByRole("textbox", { name: "YAML front matter" });
  await expect(raw).toHaveValue(/status: published/);
  // 他のキーは残る。
  await expect(raw).toHaveValue(/title: Designing quieter software/);
  await expect(raw).toHaveValue(/- editor/);
  // Title UI はファイル名のまま（ADR-008）。
  await expect(app.titleInput).toHaveValue("designing-quieter-software");
  await expect(app.dirtyDot).toHaveCount(0);
});

test("AC-G-11: Raw に足した未知のキーは Fields の編集後も残る", async ({ app: _app, page }) => {
  await page.getByRole("button", { name: /^Metadata/ }).click();
  await page.getByRole("tab", { name: "Raw" }).click();
  const raw = page.getByRole("textbox", { name: "YAML front matter" });
  await raw.press("Control+End");
  await raw.pressSequentially("\nreviewer: alice # keep me");
  await expect(page.getByRole("button", { name: /^Metadata/ })).toHaveText(/5 fields/);

  await page.getByRole("tab", { name: "Fields" }).click();
  await page.getByLabel("status", { exact: true }).fill("final");
  await page.getByRole("tab", { name: "Raw" }).click();
  await expect(raw).toHaveValue(/reviewer: alice # keep me/);
  await expect(raw).toHaveValue(/status: final/);
});

test("AC-G-13 AC-G-14: 壊れた YAML を破棄せず、エラーを示す", async ({ app: _app, page }) => {
  await page.getByRole("button", { name: /^Metadata/ }).click();
  await page.getByRole("tab", { name: "Raw" }).click();
  const raw = page.getByRole("textbox", { name: "YAML front matter" });
  await raw.press("Control+End");
  await raw.pressSequentially("\nbroken: [unclosed");

  await expect(page.getByText("YAML エラー")).toBeVisible();
  await expect(page.locator(".metadata-raw .metadata-error")).toBeVisible();
  await expect(raw).toHaveValue(/broken: \[unclosed/);

  await page.getByRole("tab", { name: "Fields" }).click();
  await expect(page.getByText("YAML を解析できないため")).toBeVisible();
  await expect(page.getByLabel("status", { exact: true })).toBeDisabled();
});

test("AC-G-10: Title を編集しても Front Matter が増えない", async ({ app, page }) => {
  await app.openNote("editor-principles.md");
  await expect(page.getByRole("button", { name: /^Metadata/ })).toHaveCount(0);
  await app.titleInput.fill("Editor rules");
  await app.titleInput.press("Enter");
  await expect(app.breadcrumb).toContainText("Editor rules.md");
  await expect(page.getByRole("button", { name: /^Metadata/ })).toHaveCount(0);
  await expect(app.editor).not.toContainText("title:");
});
