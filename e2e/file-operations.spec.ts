/**
 * ファイル操作（Reveal / Copy Path / Duplicate / Rename）の E2E。
 * acceptance-criteria.md L-6 / N-1 / N-2 / N-5 / N-6 / N-7。
 */
import type { Page } from "@playwright/test";
import { expect, pauseClock, test } from "./fixtures";

interface FallbackRevealCall {
  command: "reveal_in_file_manager" | "reveal_path";
  path: string;
}

interface QuietFallbackHook {
  revealed: () => FallbackRevealCall[];
  clearRevealed: () => void;
}

async function getRevealed(page: Page): Promise<FallbackRevealCall[]> {
  return page.evaluate(() =>
    (window as unknown as { __quietFallback: QuietFallbackHook }).__quietFallback.revealed(),
  );
}

async function clearRevealed(page: Page): Promise<void> {
  await page.evaluate(() =>
    (window as unknown as { __quietFallback: QuietFallbackHook }).__quietFallback.clearRevealed(),
  );
}

test("AC-L-6: ノート・Recent・Workspace 履歴の右クリック「エクスプローラーで表示」で対象パスが reveal へ渡る", async ({
  app,
  page,
}) => {
  await clearRevealed(page);

  // ノート行
  await app.noteRow("scratch.md").click({ button: "right" });
  await page.locator(".context-menu").getByRole("menuitem", { name: "エクスプローラーで表示" }).click();
  await expect
    .poll(() => getRevealed(page))
    .toEqual([{ command: "reveal_in_file_manager", path: "/notes/scratch.md" }]);

  // Recent 行
  await page.getByRole("button", { name: "最近のファイル" }).click();
  const recentRow = page
    .locator(".sidebar-recent .tree-row--file")
    .filter({ has: page.locator(".tree-label").getByText("meeting-notes.md", { exact: true }) });
  await recentRow.click({ button: "right" });
  await page.locator(".context-menu").getByRole("menuitem", { name: "エクスプローラーで表示" }).click();
  await expect.poll(() => getRevealed(page)).toEqual([
    { command: "reveal_in_file_manager", path: "/notes/scratch.md" },
    { command: "reveal_in_file_manager", path: "/downloads/meeting-notes.md" },
  ]);

  // Workspace 履歴の行
  await app.tree.getByRole("button", { name: "Workspace を切り替える" }).click();
  const wsPicker = page.getByRole("menu", { name: "Workspace" });
  await wsPicker.getByRole("menuitem", { name: /work-notes/ }).click({ button: "right" });
  await page.locator(".context-menu").getByRole("menuitem", { name: "エクスプローラーで表示" }).click();
  await expect.poll(() => getRevealed(page)).toEqual([
    { command: "reveal_in_file_manager", path: "/notes/scratch.md" },
    { command: "reveal_in_file_manager", path: "/downloads/meeting-notes.md" },
    { command: "reveal_path", path: "/work-notes" },
  ]);
});

test("AC-N-7: ノート・Recent・Workspace 履歴の右クリック「パスをコピー」でフルパスがクリップボードに入り、Toast を出さず静かに伝わる", async ({
  app,
  page,
  context,
}) => {
  await pauseClock(page);
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const readClipboard = () => page.evaluate(() => navigator.clipboard.readText());

  // ノート行
  await app.noteRow("scratch.md").click({ button: "right" });
  await page.locator(".context-menu").getByRole("menuitem", { name: "パスをコピー" }).click();
  await expect.poll(readClipboard).toBe("/notes/scratch.md");
  await expect(app.toast).toHaveCount(0);
  await expect(app.statusCue).toContainText("パスをコピーしました");
  await expect(app.srStatus).toContainText("パスをコピーしました");

  // Recent 行
  await page.getByRole("button", { name: "最近のファイル" }).click();
  const recentRow = page
    .locator(".sidebar-recent .tree-row--file")
    .filter({ has: page.locator(".tree-label").getByText("meeting-notes.md", { exact: true }) });
  await recentRow.click({ button: "right" });
  await page.locator(".context-menu").getByRole("menuitem", { name: "パスをコピー" }).click();
  await expect.poll(readClipboard).toBe("/downloads/meeting-notes.md");
  await expect(app.toast).toHaveCount(0);
  await expect(app.statusCue).toContainText("パスをコピーしました");
  await expect(app.srStatus).toContainText("パスをコピーしました");

  // Workspace 履歴の行
  await app.tree.getByRole("button", { name: "Workspace を切り替える" }).click();
  const wsPicker = page.getByRole("menu", { name: "Workspace" });
  await wsPicker.getByRole("menuitem", { name: /work-notes/ }).click({ button: "right" });
  await page.locator(".context-menu").getByRole("menuitem", { name: "パスをコピー" }).click();
  await expect.poll(readClipboard).toBe("/work-notes");
  await expect(app.toast).toHaveCount(0);
  await expect(app.statusCue).toContainText("パスをコピーしました");
  await expect(app.srStatus).toContainText("パスをコピーしました");
});

test("AC-N-6: 右クリック「複製」で同じフォルダに新しい行ができ、Archive・Recent・複数選択のメニューには出ない", async ({
  app,
  page,
}) => {
  await pauseClock(page);
  // ルート直下の複製
  await app.noteRow("scratch.md").click({ button: "right" });
  await page.locator(".context-menu").getByRole("menuitem", { name: "複製", exact: true }).click();
  await expect(app.noteRow("scratch copy.md")).toBeVisible();
  await expect(app.noteRow("scratch.md")).toBeVisible();
  await expect(app.toast).toHaveCount(0);
  await expect(app.srStatus).toContainText("scratch.md を複製しました");

  // サブフォルダ内の複製も同じフォルダに作られる
  await app.noteRow("design.md").click({ button: "right" });
  await page.locator(".context-menu").getByRole("menuitem", { name: "複製", exact: true }).click();
  await expect(app.noteRow("design copy.md")).toBeVisible();
  await app.openNote("design copy.md");
  await expect(app.breadcrumb).toHaveText(/notes\s*›\s*docs\s*›\s*design copy\.md/);

  // Archive 区分のメニューには「複製」を出さない
  await app.archiveToggle.click();
  await app.archiveRow("2026-archive-sample.md").click({ button: "right" });
  const archiveMenu = page.locator(".context-menu");
  await expect(archiveMenu).toBeVisible();
  await expect(archiveMenu.getByRole("menuitem", { name: "アーカイブから戻す" })).toBeVisible();
  await expect(archiveMenu.getByRole("menuitem", { name: "複製", exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");

  // Recent のメニューには「複製」を出さない
  await page.getByRole("button", { name: "最近のファイル" }).click();
  const recentRow = page
    .locator(".sidebar-recent .tree-row--file")
    .filter({ has: page.locator(".tree-label").getByText("meeting-notes.md", { exact: true }) });
  await recentRow.click({ button: "right" });
  const recentMenu = page.locator(".context-menu");
  await expect(recentMenu).toBeVisible();
  await expect(recentMenu.getByRole("menuitem", { name: "パスをコピー" })).toBeVisible();
  await expect(recentMenu.getByRole("menuitem", { name: "複製", exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");

  // 複数選択のメニューには「複製」を出さない（ADR-024）
  await app.noteRow("scratch.md").click({ modifiers: ["Control"] });
  await app.noteRow("editor-principles.md").click({ modifiers: ["Control"] });
  await app.noteRow("scratch.md").click({ button: "right" });
  const multiMenu = page.locator(".context-menu");
  await expect(multiMenu).toContainText("2 件を選択中");
  await expect(multiMenu.getByRole("menuitem", { name: "複製", exact: true })).toHaveCount(0);
});

test("AC-N-1: 右クリック「名前を変更」からファイル名を変更できる", async ({ app, page }) => {
  await app.noteRow("scratch.md").click({ button: "right" });
  await page.locator(".context-menu").getByRole("menuitem", { name: "名前を変更" }).click();

  await expect(app.breadcrumb).toContainText("scratch.md");
  await expect(app.titleInput).toBeFocused();
  await expect(app.titleInput).toHaveValue("scratch");

  await page.keyboard.press("Control+A");
  await page.keyboard.type("renamed-scratch");
  await page.keyboard.press("Enter");

  await expect(app.noteRow("renamed-scratch.md")).toBeVisible();
  await expect(app.noteRow("scratch.md")).toHaveCount(0);
  await expect(app.breadcrumb).toContainText("renamed-scratch.md");
  await expect(app.titleInput).toHaveValue("renamed-scratch");
});

test("AC-N-2 AC-N-5: Rename で予約名・禁止文字・同名衝突は Inline error を出し、ファイルと名前を元へ戻す", async ({
  app,
  page,
}) => {
  await app.openNote("scratch.md");

  const cases = [
    { input: "con", errorPattern: /この名前は使えません/ },
    { input: "a/b", errorPattern: /この名前は使えません/ },
    { input: "editor-principles", errorPattern: /同じ名前のファイルが既にあります/ },
  ];

  for (const { input, errorPattern } of cases) {
    await app.titleInput.click();
    await app.titleInput.fill(input);
    await app.titleInput.press("Enter");

    await expect(page.locator(".title-error")).toBeVisible();
    await expect(page.locator(".title-error")).toContainText(errorPattern);
    await expect(app.titleInput).toHaveValue("scratch");
    await expect(app.noteRow("scratch.md")).toBeVisible();
    await expect(app.breadcrumb).toContainText("scratch.md");
  }

  await expect(app.noteRow("con.md")).toHaveCount(0);
  await expect(app.noteRow("editor-principles.md")).toBeVisible();
});
