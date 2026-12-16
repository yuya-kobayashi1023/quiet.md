/**
 * 新しいウィンドウで開く（acceptance-criteria.md L-9 / L-16、ADR-018、U-021）。
 *
 * 複数 Window の生成と同一ファイル 1 Window の制約は実アプリでしか動かないため、
 * WebView2 の CDP 経由で Window 数・開いた内容・フォーカスを確かめる。
 */
import { QuietApp } from "../e2e/fixtures";
import { expect, test } from "./fixtures";

async function ensureSidebarOpen(app: QuietApp): Promise<void> {
  const expand = app.page.getByRole("button", { name: "サイドバーを開く" });
  await expect(app.tree.or(expand)).toBeVisible({ timeout: 20_000 });
  if (await expand.isVisible()) await app.expandSidebar();
  await expect(app.tree).toBeVisible();
}

test.describe("ノート行の新しいウィンドウで開く", () => {
  test.use({
    workspaceFiles: {
      "alpha.md": "# Alpha\n\nalpha body\n",
      "beta.md": "# Beta\n\nbeta body\n",
    },
  });

  test("AC-L-9 AC-L-16: ノート行の「新しいウィンドウで開く」で Window が 1 つ増え、既に開いているファイルは Window を増やさない", async ({
    app,
    windows,
  }) => {
    await app.openNote("alpha.md");
    expect(windows()).toHaveLength(1);

    await app.noteRow("beta.md").click({ button: "right" });
    await app.page.locator(".context-menu").getByRole("menuitem", { name: "新しいウィンドウで開く" }).click();

    await expect.poll(() => windows().length, { timeout: 20_000 }).toBe(2);
    const secondPage = windows().find((p) => p !== app.page)!;
    const secondApp = new QuietApp(secondPage);
    await expect(secondApp.breadcrumb).toContainText("beta.md", { timeout: 20_000 });
    await expect(secondApp.editor).toContainText("beta body");
    await expect(app.breadcrumb).toContainText("alpha.md");

    // 既に別 Window で開いている beta.md をもう一度「新しいウィンドウで開く」→
    // Window は増やさず、開いている側の Window を前面へ出す（ADR-018 / U-021）。
    await app.noteRow("beta.md").click({ button: "right" });
    await app.page.locator(".context-menu").getByRole("menuitem", { name: "新しいウィンドウで開く" }).click();
    await expect
      .poll(() => secondPage.evaluate(() => document.hasFocus()), { timeout: 10_000 })
      .toBe(true);
    expect(windows()).toHaveLength(2);

    // 自分自身で既に開いている alpha.md でも Window は増えない（U-021）。
    await app.noteRow("alpha.md").click({ button: "right" });
    await app.page.locator(".context-menu").getByRole("menuitem", { name: "新しいウィンドウで開く" }).click();
    await expect
      .poll(() => app.page.evaluate(() => document.hasFocus()), { timeout: 10_000 })
      .toBe(true);
    expect(windows()).toHaveLength(2);
  });
});

test.describe("Workspace 履歴の新しいウィンドウで開く", () => {
  test.use({
    workspaceFiles: { "main-note.md": "# Main\n" },
    extraWorkspaces: {
      "second-ws": { "other-note.md": "# Other\n\nsecond ws body\n" },
    },
  });

  test("AC-L-9 AC-L-16: Workspace 履歴の「新しいウィンドウで開く」で Window が 1 つ増え、その Workspace が開く", async ({
    app,
    windows,
  }) => {
    expect(windows()).toHaveLength(1);

    await app.tree.getByRole("button", { name: "Workspace を切り替える" }).click();
    const wsPicker = app.page.getByRole("menu", { name: "Workspace" });
    await wsPicker.getByRole("menuitem", { name: /second-ws/ }).click({ button: "right" });
    await app.page.locator(".context-menu").getByRole("menuitem", { name: "新しいウィンドウで開く" }).click();

    await expect.poll(() => windows().length, { timeout: 20_000 }).toBe(2);
    const secondPage = windows().find((p) => p !== app.page)!;
    const secondApp = new QuietApp(secondPage);
    await ensureSidebarOpen(secondApp);
    await expect(secondApp.noteRow("other-note.md")).toBeVisible({ timeout: 20_000 });
    await expect(secondApp.tree.getByRole("button", { name: "second-ws", exact: true })).toBeVisible();
  });
});
