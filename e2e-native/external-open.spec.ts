/**
 * 外から渡された `.md` を開く（acceptance-criteria.md L-11〜L-15 / L-18、ADR-013 / ADR-018 / U-021）。
 *
 * エクスプローラーのダブルクリックや「プログラムから開く」は、Quiet の実行ファイルをパスつきで起動する。
 * 動いている Quiet があれば single instance が引数を既存のプロセスへ渡す。ここでは 2 つめのプロセスを
 * 同じ形で起動して（`openExternally`）、既存の Window で開くこと・Window が増えないこと・前面化の要求先を見る。
 * 前面化は OS のフォーカスを奪わないよう、アプリがページに残す要求の回数（`focusRequests`）で確かめる（AUTO-110）。
 */
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { QuietApp } from "../e2e/fixtures";
import { expect, focusRequests, tempDir, test } from "./fixtures";

interface StoredSettings {
  lastWorkspace?: string | null;
  recentFiles?: { path: string }[];
}

async function storedSettings(appData: string): Promise<StoredSettings> {
  return JSON.parse(await readFile(path.join(appData, "settings.json"), "utf8").catch(() => "{}")) as StoredSettings;
}

/** 区切りと大小文字をそろえる（canonical path は 8.3 形式の短い名前を展開するので、末尾で比べる）。 */
const key = (p: string) => p.replace(/\\/g, "/").toLowerCase();

test.use({
  workspaceFiles: {
    "alpha.md": "# Alpha\n\nalpha body\n",
    "beta.md": "# Beta\n\nbeta body\n",
  },
  extraWorkspaces: {
    "second-ws": { "other-note.md": "# Other\n\nsecond ws body\n" },
  },
});

test("AC-L-11 AC-L-15: 今の Workspace の .md を外から開くと、同じ Window で開いて選択行が移り、Window は増えない", async ({
  app,
  windows,
  workspace,
  openExternally,
}) => {
  await app.openNote("alpha.md");
  await expect(app.noteRow("alpha.md")).toHaveAttribute("aria-current", "true");

  await openExternally(path.join(workspace, "beta.md"));
  await expect(app.breadcrumb).toContainText("beta.md");
  await expect(app.editor).toContainText("beta body");
  await expect(app.noteRow("beta.md")).toHaveAttribute("aria-current", "true");
  await expect(app.noteRow("alpha.md")).not.toHaveAttribute("aria-current", "true");
  // 受け取った Window を前面へ出す（ADR-018）。
  await expect.poll(() => focusRequests(app.page)).toBe(1);
  expect(windows()).toHaveLength(1);
});

test("AC-L-12 AC-L-15: どの Workspace にも属さない .md は同じ Window で開いて Recent に積み、Workspace は変えない", async ({
  app,
  windows,
  appData,
  openExternally,
}) => {
  const outside = await tempDir("quiet-e2e-outside-");
  try {
    const loose = path.join(outside, "loose-note.md");
    await writeFile(loose, "# Loose\n\nloose body\n");
    await app.openNote("alpha.md");

    await openExternally(loose);
    await expect(app.breadcrumb).toContainText("loose-note.md");
    await expect(app.editor).toContainText("loose body");
    expect(windows()).toHaveLength(1);
    // Workspace は切り替えず、Recent に積む（ADR-013 §5）。
    await expect(app.noteRow("alpha.md")).toBeVisible();
    // Recent 区分は既定で畳まれている。開いて行を見る。
    const recent = app.page.getByRole("region", { name: "Recent" });
    const toggle = recent.getByRole("button", { name: "最近のファイル" });
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await toggle.click();
    await expect(recent.locator(".tree-row--file")).toHaveCount(1);
    await expect(recent.locator(".tree-row--file")).toContainText("loose-note.md");
    await expect
      .poll(async () => ((await storedSettings(appData)).recentFiles ?? []).map((f) => key(f.path)))
      .toEqual([expect.stringMatching(/\/loose-note\.md$/)]);
    await expect.poll(() => focusRequests(app.page)).toBe(1);
  } finally {
    await rm(outside, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("AC-L-13 AC-L-15: Workspace 履歴にある別 Workspace の .md は、その Workspace に切り替えてから同じ Window で開き、Recent に積まない", async ({
  app,
  windows,
  appData,
  extraWorkspacePaths,
  openExternally,
}) => {
  const secondWs = extraWorkspacePaths["second-ws"]!;
  await app.openNote("alpha.md");

  await openExternally(path.join(secondWs, "other-note.md"));
  await expect(app.tree.getByRole("button", { name: "second-ws", exact: true })).toBeVisible();
  await expect(app.breadcrumb).toContainText("other-note.md");
  await expect(app.editor).toContainText("second ws body");
  await expect(app.noteRow("other-note.md")).toHaveAttribute("aria-current", "true");
  await expect(app.noteRow("alpha.md")).toHaveCount(0);
  expect(windows()).toHaveLength(1);

  // 切り替えが設定へ書かれてから、Recent に積まれていないことを見る。
  await expect
    .poll(async () => key((await storedSettings(appData)).lastWorkspace ?? ""))
    .toMatch(/\/second-ws$/);
  expect((await storedSettings(appData)).recentFiles ?? []).toEqual([]);
  await expect(app.page.getByRole("region", { name: "Recent" })).toHaveCount(0);
});

test("AC-L-14 AC-L-15: 既に開いているファイルを外から開くと、それを表示している Window を前面へ出し、Window を増やさない", async ({
  app,
  windows,
  workspace,
  openExternally,
}) => {
  // 受け取る Window 自身が開いているファイル。開き直さず、前面へ出すだけ。
  await app.openNote("alpha.md");
  await app.focusEditorEnd();
  await app.page.keyboard.type(" kept");
  await openExternally(path.join(workspace, "alpha.md"));
  await expect.poll(() => focusRequests(app.page)).toBe(1);
  await expect(app.breadcrumb).toContainText("alpha.md");
  await expect(app.editor).toContainText("alpha body kept");
  expect(windows()).toHaveLength(1);

  // 別の Window が開いているファイル。そちらを前面へ出し、受け取った側では開かない（U-021）。
  await app.noteRow("beta.md").click({ button: "right" });
  await app.page.locator(".context-menu").getByRole("menuitem", { name: "新しいウィンドウで開く" }).click();
  await expect.poll(() => windows().length, { timeout: 20_000 }).toBe(2);
  const second = new QuietApp(windows().find((p) => p !== app.page)!);
  await expect(second.breadcrumb).toContainText("beta.md", { timeout: 20_000 });
  const before = await focusRequests(second.page);

  await openExternally(path.join(workspace, "beta.md"));
  await expect.poll(() => focusRequests(second.page)).toBe(before + 1);
  expect(await focusRequests(app.page)).toBe(1);
  await expect(app.breadcrumb).toContainText("alpha.md");
  expect(windows()).toHaveLength(2);
});

test("AC-L-18: 終了している状態から別 Workspace の .md を開くと、その Workspace が開いた状態で起動する", async ({
  app,
  windows,
  extraWorkspacePaths,
  restart,
}) => {
  await app.openNote("alpha.md");
  const other = path.join(extraWorkspacePaths["second-ws"]!, "other-note.md");

  const relaunched = await restart("close", undefined, other);
  await expect(relaunched.tree.getByRole("button", { name: "second-ws", exact: true })).toBeVisible();
  await expect(relaunched.breadcrumb).toContainText("other-note.md");
  await expect(relaunched.editor).toContainText("second ws body");
  await expect(relaunched.noteRow("other-note.md")).toHaveAttribute("aria-current", "true");
  expect(windows()).toHaveLength(1);
});
