/**
 * 新しいウィンドウで開く（acceptance-criteria.md L-9 / L-16、ADR-018、U-021）。
 *
 * 複数 Window の生成と同一ファイル 1 Window の制約は実アプリでしか動かないため、
 * WebView2 の CDP 経由で Window 数・開いた内容・前面化の要求先を確かめる。
 *
 * 前面化は OS のフォーカスを奪うので、E2E ではアプリがページに残す前面化要求の回数
 * （`focusRequests`）で確かめる。`document.hasFocus()` は Playwright が CDP で focus を模すため
 * どの Window でも true になり、どれを前に出したかの判定に使えない（AUTO-110）。
 */
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { QuietApp } from "../e2e/fixtures";
import { expect, focusRequests, test, type NativeFixtures } from "./fixtures";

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

    // 新しい Window を作るだけでは、どちらの Window にも前面化を要求しない（作成時の表示は OS に任せる）。
    expect(await focusRequests(app.page)).toBe(0);
    expect(await focusRequests(secondPage)).toBe(0);

    // 既に別 Window で開いている beta.md をもう一度「新しいウィンドウで開く」→
    // Window は増やさず、開いている側の Window を前面へ出す（ADR-018 / U-021）。
    await app.noteRow("beta.md").click({ button: "right" });
    await app.page.locator(".context-menu").getByRole("menuitem", { name: "新しいウィンドウで開く" }).click();
    await expect.poll(() => focusRequests(secondPage), { timeout: 10_000 }).toBe(1);
    expect(await focusRequests(app.page)).toBe(0);
    expect(windows()).toHaveLength(2);

    // 自分自身で既に開いている alpha.md でも Window は増えず、自分を前面へ出す（U-021）。
    await app.noteRow("alpha.md").click({ button: "right" });
    await app.page.locator(".context-menu").getByRole("menuitem", { name: "新しいウィンドウで開く" }).click();
    await expect.poll(() => focusRequests(app.page), { timeout: 10_000 }).toBe(1);
    expect(await focusRequests(secondPage)).toBe(1);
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

  async function openSecondWorkspace(app: QuietApp, windows: NativeFixtures["windows"]) {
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
    return secondApp;
  }

  test("AC-L-9 AC-L-16: Workspace 履歴の「新しいウィンドウで開く」で Window が 1 つ増え、その Workspace が開く", async ({
    app,
    windows,
  }) => {
    await openSecondWorkspace(app, windows);
  });

  test("AC-K-1 AC-K-2: 別フォルダを別窓で開いても両窓で外部変更を読み直す", async ({
    app, windows, workspace, extraWorkspacePaths,
  }) => {
    await app.openNote("main-note.md");
    const second = await openSecondWorkspace(app, windows);
    await second.openNote("other-note.md");

    await writeFile(path.join(extraWorkspacePaths["second-ws"]!, "other-note.md"), "external B");
    await expect(second.editor).toHaveText("external B");
    await expect(app.editor).toContainText("Main");
    await writeFile(path.join(workspace, "main-note.md"), "external A");
    await expect(app.editor).toHaveText("external A");
    await expect(second.editor).toHaveText("external B");
    for (const win of [app, second]) {
      await expect(win.dirtyDot).toHaveCount(0);
      await expect(win.page.getByRole("alert")).toHaveCount(0);
    }
  });

  test("AC-J-3 AC-J-15: 別フォルダを別窓で開いても両窓からそれぞれのファイルへ保存できる", async ({
    app, windows, workspace, extraWorkspacePaths,
  }) => {
    await app.openNote("main-note.md");
    const second = await openSecondWorkspace(app, windows);
    await second.openNote("other-note.md");

    const fileA = path.join(workspace, "main-note.md");
    const fileB = path.join(extraWorkspacePaths["second-ws"]!, "other-note.md");
    for (const [win, file, text] of [[second, fileB, "saved B"], [app, fileA, "saved A"]] as const) {
      // 窓を前面に出さず、CDP で各 Window のページへ直接入力する。
      await win.replaceBody(text);
      await expect(win.editor).toHaveText(text);
      // 入力が届いた（点が出た）のを見てから、保存の結果をディスクの中身で待つ（G-029）。
      await expect(win.dirtyDot).toBeVisible();
      await expect.poll(() => readFile(file, "utf8")).toBe(text);
      await expect(win.dirtyDot).toHaveCount(0);
      await expect.soft(win.page.getByRole("alert")).toHaveCount(0);
    }
    // A の保存が B に書き込まれていないことも確かめる。
    expect(await readFile(fileB, "utf8")).toBe("saved B");
  });
});
