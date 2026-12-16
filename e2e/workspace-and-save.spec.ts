/**
 * Workspace を開く → 作成 → 編集 → 自動保存（acceptance-criteria.md A / B / J / N）。
 *
 * ブラウザ用フォールバックは保存先がメモリなので、「保存された」ことは
 * 別の文書へ移って戻り、本文が残っていることと全文検索に掛かることで確かめる。
 */
import { expect, QuietApp, test } from "./fixtures";

test("AC-B-16 AC-A-11: 起動すると Workspace が開き、サブフォルダの .md まで一覧に出る", async ({ app }) => {
  await expect(app.tree.getByRole("button", { name: "notes", exact: true })).toBeVisible();
  for (const name of ["design.md", "scratch.md", "designing-quieter-software.md", "editor-principles.md"]) {
    await expect(app.noteRow(name)).toBeVisible();
  }
  // Archive 済みのものは Notes に出ない。
  await expect(app.noteRow("2026-archive-sample.md")).toHaveCount(0);
  await expect(app.breadcrumb).toHaveText(/notes\s*›\s*designing-quieter-software\.md/);
});

test("AC-B-1 AC-N-3: + で新規ノートを作り、タイトル欄の編集でファイル名が変わる", async ({ app, page }) => {
  await app.tree.getByRole("button", { name: "新規ノート" }).click();

  // 作成直後は新しい行が増え、タイトル欄が Rename 状態になる。
  await expect(app.noteRow("Untitled.md")).toBeVisible();
  await expect(app.titleInput).toBeFocused();

  await page.keyboard.press("Control+A");
  await page.keyboard.type("Meeting log");
  await page.keyboard.press("Enter");

  await expect(app.noteRow("Meeting log.md")).toBeVisible();
  await expect(app.noteRow("Untitled.md")).toHaveCount(0);
  await expect(app.breadcrumb).toContainText("Meeting log.md");
  // Enter で本文へ移る。
  await expect(app.editor).toBeFocused();
});

test("AC-J-1 AC-J-2 AC-J-3 AC-B-9 AC-B-10 AC-C-1: 編集すると Dirty dot が出て、自動保存で消える", async ({ app, page }) => {
  await app.openNote("scratch.md");
  await expect(app.dirtyDot).toHaveCount(0);

  await app.focusEditorEnd();
  await page.keyboard.type("autosaved line");

  await expect(app.noteRow("scratch.md").getByRole("img", { name: "未保存の変更があります" })).toBeVisible();
  // U-008: 最終入力から 700ms で保存される。固定待ちはせず、dot が消えるのを待つ。
  await expect(app.dirtyDot).toHaveCount(0);

  // 保存された内容が残っている（別文書へ移って戻る）。
  await app.openNote("editor-principles.md");
  await app.openNote("scratch.md");
  await expect(app.editor).toContainText("autosaved line");
});

test("AC-J-4 AC-B-11: Ctrl+S で即時保存され、Status bar に Saved を出さない", async ({ app, page }) => {
  await app.openNote("scratch.md");
  await app.focusEditorEnd();
  await page.keyboard.type("x");
  await page.keyboard.press("Control+S");
  await expect(app.dirtyDot).toHaveCount(0);
  await expect(page.getByRole("contentinfo")).not.toContainText(/Saved|保存しました/);
});

test("AC-J-16: 文書を切り替えると保留中の変更が即時保存される", async ({ app, page }) => {
  await app.openNote("scratch.md");
  await app.focusEditorEnd();
  await page.keyboard.type("switch-save-marker");
  // 自動保存を待たずに切り替える。
  await app.openNote("editor-principles.md");
  await expect(app.dirtyDot).toHaveCount(0);

  // 全文検索に掛かる = フォールバックのファイルに書かれた。
  await page.keyboard.press("Control+Shift+F");
  const panel = page.getByRole("dialog", { name: "ワークスペース内を検索" });
  await panel.getByRole("textbox", { name: "ワークスペース内の本文を検索" }).fill("switch-save-marker");
  await expect(panel.locator(".search-group-name")).toHaveText(["scratch.md"]);
});

test("AC-J-13: 自動保存の前後でカーソル位置が変わらない", async ({ app, page }) => {
  await app.openNote("editor-principles.md");
  await app.editor.getByText("Quiet by default.").click();
  await page.keyboard.press("End");
  await page.keyboard.type(" Really");
  const status = page.getByRole("contentinfo");
  await expect(status).toContainText("Ln 3, Col 25");
  await expect(app.dirtyDot).toHaveCount(0);
  await expect(status).toContainText("Ln 3, Col 25");
  // カーソルが動いていなければ、続けて打った文字は同じ位置へ入る。
  await page.keyboard.type("!");
  await expect(app.editor).toContainText("Quiet by default. Really!");
});

test("AC-J-12: 自動保存は最終入力から 700ms で走る（U-008）", async ({ page }) => {
  // 時計を止めて進め方を握る。実時間に頼らないので CI の遅さに左右されない。
  await page.clock.install({ time: new Date("2026-12-01T09:00:00") });
  await page.goto("/");
  const app = new QuietApp(page);
  await expect(app.editor).toBeVisible();
  await app.expandSidebar();
  await app.openNote("scratch.md");
  await page.clock.pauseAt(new Date("2026-12-01T10:00:00"));

  await app.focusEditorEnd();
  await page.keyboard.type("tick");
  await expect(app.dirtyDot).toBeVisible();

  await page.clock.runFor(650);
  await expect(app.dirtyDot).toBeVisible();
  // 途中で打つと数え直す。
  await page.keyboard.type("!");
  await page.clock.runFor(650);
  await expect(app.dirtyDot).toBeVisible();

  await page.clock.runFor(100);
  await expect(app.dirtyDot).toHaveCount(0);
});
