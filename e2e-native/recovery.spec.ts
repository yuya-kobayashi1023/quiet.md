/**
 * Crash recovery（acceptance-criteria.md O / U-014 / ADR-035）。
 *
 * 未保存の本文を snapshot に書かせたあと、プロセスを強制終了して（クラッシュ相当）起動し直し、
 * 同じ文書を開いたときに本文を取り戻せることを、ディスクと App data の中身で確かめる。
 *
 * 自動保存が先に書いてしまうと snapshot が残らないので、設定で自動保存を切ってから書く。
 */
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import type { QuietApp } from "../e2e/fixtures";
import { expect, test } from "./fixtures";

const ORIGINAL = "# Note\n\nfirst line\n";
const UNSAVED = "unsaved after crash";

test.use({ workspaceFiles: { "note.md": ORIGINAL, "other.md": "# Other\n" } });

const read = (file: string) => readFile(file, "utf8");

/** App data に残っている snapshot（`recovery/*.json`）の中身。退避したもの（`discarded/`）は数えない。 */
async function liveSnapshots(appData: string): Promise<string[]> {
  const dir = path.join(appData, "recovery");
  const names = await readdir(dir).catch(() => [] as string[]);
  const files = names.filter((name) => name.endsWith(".json"));
  return Promise.all(files.map((name) => read(path.join(dir, name))));
}

async function discardedSnapshots(appData: string): Promise<string[]> {
  const dir = path.join(appData, "recovery", "discarded");
  const names = await readdir(dir).catch(() => [] as string[]);
  return Promise.all(names.map((name) => read(path.join(dir, name))));
}

async function setAutosave(app: QuietApp, enabled: boolean): Promise<void> {
  await app.page.getByRole("button", { name: "設定" }).click();
  const toggle = app.page.getByRole("switch", { name: "自動保存" });
  await expect(toggle).toHaveAttribute("aria-checked", String(!enabled));
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", String(enabled));
  await app.page.keyboard.press("Escape");
  await expect(toggle).toHaveCount(0);
}

/** 未保存の本文を snapshot に書かせてから強制終了し、起動し直して note.md を開く。 */
async function crashWithUnsavedText(
  app: QuietApp,
  appData: string,
  crashAndRelaunch: () => Promise<QuietApp>,
): Promise<QuietApp> {
  await setAutosave(app, false);
  await app.openNote("note.md");
  await app.focusEditorEnd();
  await app.page.keyboard.type(UNSAVED);
  await expect(app.dirtyDot).toBeVisible();
  // snapshot は 4 秒間隔（AUTO-010）。書かれるまで待つ。
  await expect
    .poll(async () => (await liveSnapshots(appData)).some((s) => s.includes(UNSAVED)), {
      timeout: 15_000,
    })
    .toBe(true);

  const next = await crashAndRelaunch();
  await next.openNote("note.md");
  return next;
}

test("AC-O-1 AC-O-2: クラッシュ後に開くと未保存の本文を復元し、選ぶまでファイルを書き換えず、保存後は snapshot が残らない", async ({ app, workspace, appData, crashAndRelaunch }) => {
  const file = path.join(workspace, "note.md");
  const next = await crashWithUnsavedText(app, appData, crashAndRelaunch);

  const banner = next.page.getByRole("alert");
  await expect(banner).toContainText("前回保存されなかった変更を復元しました");
  await expect(next.editor).toContainText(UNSAVED);
  expect(await read(file)).toBe(ORIGINAL);

  // 自動保存を有効にして入力し、700ms を過ぎて 4 秒ごとの snapshot に反映されるまで待つ。
  await setAutosave(next, true);
  await next.focusEditorEnd();
  const extra = " edited before choosing";
  await next.page.keyboard.type(extra);
  await expect
    .poll(async () => (await liveSnapshots(appData)).some((s) => s.includes(extra)), {
      timeout: 15_000,
    })
    .toBe(true);
  expect(await read(file)).toBe(ORIGINAL);

  // 選ばずに別の文書へ移っても（ここで保存が走る）ファイルは書き換えず、戻るとまた出る。
  await next.openNote("other.md");
  await expect(banner).toHaveCount(0);
  expect(await read(file)).toBe(ORIGINAL);
  await next.openNote("note.md");
  await expect(banner).toContainText("前回保存されなかった変更を復元しました");
  await expect(next.editor).toContainText(extra.trim());

  await banner.getByRole("button", { name: "復元した内容で続ける" }).click();
  await expect(banner).toHaveCount(0);
  await expect(next.dirtyDot).toHaveCount(0);

  await expect.poll(() => read(file)).toContain(UNSAVED);
  expect(await read(file)).toContain(extra);
  await expect.poll(() => liveSnapshots(appData)).toEqual([]);
});

test("AC-O-1: クラッシュ後の復元を断るとファイルの内容に戻り、本文は App data に退避して消さない", async ({ app, workspace, appData, crashAndRelaunch }) => {
  const file = path.join(workspace, "note.md");
  const next = await crashWithUnsavedText(app, appData, crashAndRelaunch);

  const banner = next.page.getByRole("alert");
  await banner.getByRole("button", { name: "ファイルの内容に戻す" }).click();
  await expect(banner).toHaveCount(0);
  await expect(next.editor).not.toContainText(UNSAVED);
  await expect(next.toast).toContainText("復元した変更を破棄しました");
  expect(await read(file)).toBe(ORIGINAL);

  await expect.poll(() => liveSnapshots(appData)).toEqual([]);
  expect((await discardedSnapshots(appData)).some((s) => s.includes(UNSAVED))).toBe(true);

  // 開き直しても、もう出ない。
  await next.openNote("other.md");
  await next.openNote("note.md");
  await expect(next.editor).toContainText("first line");
  await expect(banner).toHaveCount(0);
});
