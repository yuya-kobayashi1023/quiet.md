/** Front Matter UI（acceptance-criteria.md G / ADR-002）。 */
import { expect, test } from "./fixtures";

test("AC-G-1 AC-G-2: Front Matter を認識し、閉じた状態で メタデータ · N 項目 を出す", async ({ app }) => {
  await app.useSourceEditing();
  const summary = app.metadataSummary;
  await expect(summary).toHaveText(/メタデータ\s*·\s*4 項目/);
  await expect(summary).toHaveAttribute("aria-expanded", "false");
});

test("AC-G-2: Live ではタグ・状態・作成日を要約して出す（ADR-030）", async ({ app }) => {
  const summary = app.metadataSummary;
  await expect(summary).toContainText("design · editor");
  await expect(summary).toContainText("draft");
  await expect(summary).toContainText("2026-09-04");
  await expect(summary).toHaveAttribute("aria-expanded", "false");
});

test("AC-G-3 AC-G-5 AC-G-6 AC-G-7 AC-G-8: Fields に title / tags / status / created が出る", async ({ app: _app, page }) => {
  await page.getByRole("button", { name: "メタデータ", exact: true }).click();
  await expect(page.getByRole("tab", { name: "Fields" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByLabel("title", { exact: true })).toHaveValue("Designing quieter software");
  await expect(page.getByLabel("tags", { exact: true })).toHaveValue("design, editor");
  await expect(page.getByLabel("status", { exact: true })).toHaveValue("draft");
  await expect(page.getByLabel("created", { exact: true })).toHaveValue("2026-09-04");
});

test("AC-G-4 AC-G-9: Fields の編集が Raw へ反映され、Title UI は変わらない", async ({ app, page }) => {
  await page.getByRole("button", { name: "メタデータ", exact: true }).click();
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

test("AC-G-11: Raw に足した未知のキーは Fields の編集後も残る", async ({ app, page }) => {
  await app.useSourceEditing();
  await page.getByRole("button", { name: "メタデータ", exact: true }).click();
  await page.getByRole("tab", { name: "Raw" }).click();
  const raw = page.getByRole("textbox", { name: "YAML front matter" });
  await raw.press("Control+End");
  await raw.pressSequentially("\nreviewer: alice # keep me");
  await expect(page.getByRole("button", { name: "メタデータ", exact: true })).toHaveText(/5 項目/);

  await page.getByRole("tab", { name: "Fields" }).click();
  await page.getByLabel("status", { exact: true }).fill("final");
  await page.getByRole("tab", { name: "Raw" }).click();
  await expect(raw).toHaveValue(/reviewer: alice # keep me/);
  await expect(raw).toHaveValue(/status: final/);
});

test("AC-G-13 AC-G-14: 壊れた YAML を破棄せず、エラーを示す", async ({ app: _app, page }) => {
  await page.getByRole("button", { name: "メタデータ", exact: true }).click();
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
  await expect(page.getByRole("button", { name: "メタデータ", exact: true })).toHaveCount(0);
  await app.titleInput.fill("Editor rules");
  await app.titleInput.press("Enter");
  await expect(app.breadcrumb).toContainText("Editor rules.md");
  await expect(page.getByRole("button", { name: "メタデータ", exact: true })).toHaveCount(0);
  await expect(app.editor).not.toContainText("title:");
});

test("AC-G-11 AC-G-12: 閉じフェンスで終わる Front Matter だけの版に戻して a・保存・b・保存しても、YAML が残る（#128 #129）", async ({
  app,
  page,
}) => {
  await app.noteRow("scratch.md").click();
  await expect(app.titleInput).toHaveValue("scratch");
  await page.clock.install({ time: new Date("2026-12-01T09:00:00") });
  await page.evaluate(
    ([p, at, text]) =>
      (
        window as unknown as { __quietFallback: { seedHistory: (path: string, version: unknown) => void } }
      ).__quietFallback.seedHistory(p, { at, trigger: "save", content: text }),
    ["/notes/scratch.md", new Date("2026-12-01T08:55:00").getTime(), "---\ncustom: old # keep me\n---"] as const,
  );
  await page.keyboard.press("ControlOrMeta+k");
  await page.keyboard.type(">変更履歴");
  await page.keyboard.press("Enter");
  await page.getByRole("dialog", { name: "変更履歴" }).getByRole("option").first().press("Enter");
  await page.getByRole("button", { name: "この版に戻す" }).click();
  await expect(app.editor).toBeFocused();

  await page.keyboard.type("a");
  await page.keyboard.press("ControlOrMeta+s");
  await expect(app.dirtyDot).toHaveCount(0);
  await page.keyboard.type("b");
  await page.keyboard.press("ControlOrMeta+s");
  await expect(app.dirtyDot).toHaveCount(0);

  await expect(app.editor).toHaveText("ab");
  await app.useSourceEditing();
  await page.getByRole("button", { name: "メタデータ", exact: true }).click();
  await page.getByRole("tab", { name: "Raw" }).click();
  await expect(page.getByRole("textbox", { name: "YAML front matter" })).toHaveValue("custom: old # keep me");
});
