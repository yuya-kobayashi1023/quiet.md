/**
 * Crash recovery（acceptance-criteria.md O / U-014 / ADR-035）。
 *
 * 未保存の本文を snapshot に書かせたあと、プロセスを強制終了して（クラッシュ相当）起動し直し、
 * 同じ文書を開いたときに本文を取り戻せることを、ディスクと App data の中身で確かめる。
 *
 * 自動保存が先に書いてしまうと snapshot が残らないので、設定で自動保存を切ってから書く。
 */
import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { DiskRevision } from "../src/domain/document/types";
import type { QuietApp } from "../e2e/fixtures";
import { expect, tempDir, test } from "./fixtures";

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

type TauriWindow = {
  __TAURI_INTERNALS__?: {
    invoke: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
  };
};

/** 実アプリの Tauri IPC 境界を通して command を呼び、成功またはエラーコードを返す。 */
async function invokeTauri<T>(
  page: QuietApp["page"],
  cmd: string,
  args: Record<string, unknown>,
): Promise<{ ok: true; value: T } | { ok: false; code: string | null }> {
  return page.evaluate(
    async ({ cmd: command, args: payload }) => {
      const internals = (window as unknown as TauriWindow).__TAURI_INTERNALS__;
      if (!internals) throw new Error("Tauri IPC is unavailable");
      try {
        return { ok: true as const, value: await internals.invoke<T>(command, payload) };
      } catch (error) {
        const code =
          error && typeof error === "object" && "code" in error && typeof error.code === "string"
            ? error.code
            : null;
        return { ok: false as const, code };
      }
    },
    { cmd, args },
  );
}

async function writeUnsavedText(app: QuietApp, appData: string): Promise<void> {
  await app.setAutosave(false);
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
}

/** 未保存の本文を snapshot に書かせてから強制終了し、起動し直して note.md を開く。 */
async function crashWithUnsavedText(
  app: QuietApp,
  appData: string,
  crashAndRelaunch: () => Promise<QuietApp>,
): Promise<QuietApp> {
  await writeUnsavedText(app, appData);
  const next = await crashAndRelaunch();
  await next.openNote("note.md");
  return next;
}

test("AC-O-1 AC-O-3 AC-K-3: v0.1.9 の設定と未保存ノートを引き継ぎ、選択前の再終了と外部変更から両方の版を守る", async ({
  app, workspace, appData, restart,
}) => {
  await writeUnsavedText(app, appData);
  const file = path.join(workspace, "note.md");
  const original = "\uFEFF# 日本語\r\n\r\n原本\r\n";
  const draft = "# 日本語\n\n原本\n更新前の下書き";
  const settingsFile = path.join(appData, "settings.json");
  const metadataFile = path.join(workspace, ".quiet", "workspace.json");
  const metadata = {
    version: 1, pinned: ["note.md"], archived: ["other.md"], lastOpened: "note.md", expandedFolders: [],
  };
  // v0.1.9 (c574ee9) の AppSettings。後から増えた 3 モードのキーは無い。
  const settings = {
    autosave: true, openLastNoteOnLaunch: true, defaultLocation: null, lastWorkspace: workspace,
    fontSize: 16, lineWrap: false, spellCheck: false, tabWidth: 4, syncScroll: false,
    halfWidthAscii: false, halfWidthSeparators: false, theme: "dark", palette: "iris",
    previewTypeface: "sans", compactSidebar: true, showCreatedAt: true, sidebarCollapsed: false,
    viewMode: "write", editMode: "source", countMode: "words", searchIncludeArchived: false,
    recentFiles: [], cursorPositions: [],
    workspaces: [{ path: workspace, name: path.basename(workspace), openedAt: 1790000000000 }],
  };
  const upgraded = await restart("crash", async () => {
    // 一時パスに対応するファイル名だけ借りる。旧版のキー生成は Rust 側で独立に検証する。
    const dir = path.join(appData, "recovery");
    const names = (await readdir(dir)).filter((name) => name.endsWith(".json"));
    expect(names).toHaveLength(1);
    const snapshot = path.join(dir, names[0]!);
    const docPath: string = JSON.parse(await read(snapshot)).path;
    await writeFile(snapshot, JSON.stringify({ path: docPath, content: draft, savedAt: 1790000000123 }));
    await writeFile(file, original);
    await writeFile(settingsFile, JSON.stringify(settings, null, 2));
    await writeFile(metadataFile, JSON.stringify(metadata, null, 2));
  });
  const checkRecovery = async (current: QuietApp, text: string) => {
    await expect(current.breadcrumb).toContainText("note.md");
    await expect(current.page.getByRole("alert")).toContainText("前回保存されなかった変更を復元しました");
    await expect(current.editor).toContainText(text);
    await expect(current.page.locator("html")).toHaveAttribute("data-theme", "dark");
    await expect(current.page.locator("html")).toHaveAttribute("data-palette", "iris");
    expect(await read(file)).toBe(original);
  };
  await checkRecovery(upgraded, "更新前の下書き");
  await expect(upgraded.noteRow("note.md").locator(".tree-pin")).toBeVisible();
  await upgraded.archiveToggle.click();
  await expect(upgraded.archiveRow("other.md")).toBeVisible();

  // 選ばずにウィンドウを閉じたとき、直前の追記まで退避する。
  await upgraded.focusEditorEnd();
  await upgraded.page.keyboard.type(" before close");
  const reopened = await restart("close");
  await checkRecovery(reopened, "更新前の下書き before close");
  expect(JSON.parse(await read(settingsFile))).toMatchObject({
    fontSize: 16, tabWidth: 4, lineWrap: false, editMode: "source", autosave: true,
    focusMode: false, typewriterMode: false, zenMode: false,
  });
  expect(JSON.parse(await read(metadataFile))).toEqual(metadata);

  // さらに選択前に再クラッシュ。最後に書き終えた snapshot から復元する。
  await reopened.focusEditorEnd();
  await reopened.page.keyboard.type(" before crash");
  const latest = draft + " before close before crash";
  await expect.poll(async () => (await liveSnapshots(appData)).map((s) => JSON.parse(s).content),
    { timeout: 15_000 }).toEqual([latest]);
  const again = await restart("crash");
  await checkRecovery(again, "更新前の下書き before close before crash");

  const banner = again.page.getByRole("alert");
  await writeFile(file, original + "外部版1");
  await expect(banner).toContainText("エディタの外で変更");
  await writeFile(file, original + "外部版2");
  await again.focusEditorEnd();
  await again.page.keyboard.type(" conflict");
  await expect.poll(async () => (await liveSnapshots(appData)).map((s) => JSON.parse(s).content),
    { timeout: 15_000 }).toEqual([latest + " conflict"]);
  expect(await read(file)).toBe(original + "外部版2");
  await banner.getByRole("button", { name: "ディスクから再読込" }).click();
  await expect(again.editor).toContainText("外部版2");
  expect((await discardedSnapshots(appData)).map((s) => JSON.parse(s).content)).toEqual([latest + " conflict"]);
  expect(await read(file)).toBe(original + "外部版2");
  expect(await read(path.join(workspace, "other.md"))).toBe("# Other\n");
});

test("AC-O-1 AC-O-2: クラッシュ後に開くと未保存の本文を復元し、選ぶまでファイルを書き換えず、保存後は snapshot が残らない", async ({ app, workspace, appData, crashAndRelaunch }) => {
  const file = path.join(workspace, "note.md");
  const next = await crashWithUnsavedText(app, appData, crashAndRelaunch);

  const banner = next.page.getByRole("alert");
  await expect(banner).toContainText("前回保存されなかった変更を復元しました");
  await expect(next.editor).toContainText(UNSAVED);
  expect(await read(file)).toBe(ORIGINAL);

  // 自動保存を有効にして入力し、700ms を過ぎて 4 秒ごとの snapshot に反映されるまで待つ。
  await next.setAutosave(true);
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

  // 復元した本文は未保存（点が出ている）。続けると保存され、点が消える（G-029）。
  await expect(next.dirtyDot).toBeVisible();
  await banner.getByRole("button", { name: "復元した内容で続ける" }).click();
  await expect(banner).toHaveCount(0);
  await expect.poll(() => read(file)).toContain(UNSAVED);
  await expect(next.dirtyDot).toHaveCount(0);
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

test("AC-O-1 AC-K-3: 古い控えから「自分の変更を残す」で原稿を保存し、退避した元の外部版を変更履歴から復元できる", async ({
  app, workspace, appData, restart,
}) => {
  const file = path.join(workspace, "note.md");
  const externalB = "# Note\n\nexternal version B\n";
  const draft = ORIGINAL + UNSAVED;
  await writeUnsavedText(app, appData);

  // 落ちている間にディスクが外部版 B へ進んだ状態で再起動する。
  const next = await restart("crash", async () => {
    await writeFile(file, externalB);
  }, workspace);
  await next.openNote("note.md");

  const revResult = await invokeTauri<DiskRevision>(next.page, "document_revision", { path: file });
  expect(revResult).toMatchObject({ ok: true });
  const revB = (revResult as { ok: true; value: DiskRevision }).value;

  const banner = next.page.getByRole("alert");
  await expect(banner).toContainText("前回保存されなかった変更を復元しました。ファイルはその後に変更されています。");
  await expect(next.editor).toContainText(UNSAVED);
  await expect(next.dirtyDot).toBeVisible();
  expect(await read(file)).toBe(externalB);
  expect(await discardedSnapshots(appData)).toEqual([]);

  // 古い控えの Ctrl+S は外部版 B を上書きせず、古い控えだと分かる競合にする。
  await next.page.keyboard.press("Control+s");
  await expect(banner).toContainText("ファイルには新しい版が保存されています。この復元した内容は、その版より古いものです。");
  expect(await read(file)).toBe(externalB);
  expect(await discardedSnapshots(appData)).toEqual([]);

  // 「自分の変更を残す」は Tauri の backup_external_revision で外部版 B を退避してから原稿を保存する（G-029: 操作 → ディスク確認 → 表示）。
  await banner.getByRole("button", { name: "自分の変更を残す" }).click();
  await expect.poll(() => read(file)).toBe(draft);
  await expect(banner).toHaveCount(0);
  await expect(next.dirtyDot).toHaveCount(0);
  await expect(next.noteRow("note.md").getByRole("img", { name: "保存に問題があります" })).toHaveCount(0);
  await expect(next.editor).toContainText(UNSAVED);
  await expect.poll(() => liveSnapshots(appData)).toEqual([]);

  // expected（revB）を添えた外部版 B が recovery/discarded に退避されている。
  const discarded = (await discardedSnapshots(appData)).map((s) => JSON.parse(s));
  expect(discarded).toHaveLength(1);
  expect(discarded[0]).toMatchObject({ content: externalB, base: revB });

  // 退避した元の外部版 B を変更履歴（「保存されなかった変更（破棄）」）から比べて復元できる。
  await next.page.keyboard.press("Control+k");
  await next.page.keyboard.type(">変更履歴");
  await next.page.keyboard.press("Enter");
  const dialog = next.page.getByRole("dialog", { name: "変更履歴" });
  await expect(dialog.getByRole("listbox")).toBeFocused();
  await dialog.getByRole("option").filter({ hasText: "保存されなかった変更（破棄）" }).click();
  const compare = next.page.getByRole("region", { name: /と比べています$/ });
  await expect(compare.locator(".compare-line--theirs").filter({ hasText: "external version B" })).toBeVisible();
  await expect(compare.locator(".compare-line--mine").filter({ hasText: UNSAVED })).toBeVisible();
  await compare.getByRole("button", { name: "この版に戻す" }).click();
  await expect(compare).toHaveCount(0);
  await expect(next.editor).toContainText("external version B");
  await expect(next.dirtyDot).toBeVisible();
  await next.page.keyboard.press("Control+s");
  await expect.poll(() => read(file)).toBe(externalB);
  await expect(next.dirtyDot).toHaveCount(0);
  await expect(banner).toHaveCount(0);
});

test("AC-O-1 AC-K-3: backup_external_revision と保存は版不一致・許可範囲外のパスで拒否し原本を上書きしない", async ({
  app, workspace, appData,
}) => {
  const file = path.join(workspace, "note.md");
  await app.openNote("note.md");
  const revAResult = await invokeTauri<DiskRevision>(app.page, "document_revision", { path: file });
  expect(revAResult).toMatchObject({ ok: true });
  const revA = (revAResult as { ok: true; value: DiskRevision }).value;

  // 1) 版不一致: ディスクが外部版 B へ進んだあとに旧版 revA で退避・保存を呼ぶと CONFLICT で拒否し、原本を上書きしない。
  const externalB = "# Note\n\nexternal version B\n";
  await writeFile(file, externalB);
  await expect(app.editor).toContainText("external version B");

  const conflictBackup = await invokeTauri<void>(app.page, "backup_external_revision", {
    path: file,
    expected: revA,
  });
  expect(conflictBackup).toEqual({ ok: false, code: "CONFLICT" });
  expect(await discardedSnapshots(appData)).toEqual([]);
  expect(await read(file)).toBe(externalB);

  for (const keepExternal of [true, false]) {
    const conflictSave = await invokeTauri<DiskRevision>(app.page, "save_document", {
      input: {
        path: file,
        content: "stale overwrite attempt",
        lineEnding: "lf",
        hasBom: false,
        expectedRevision: revA,
        keepExternal,
      },
    });
    expect(conflictSave).toEqual({ ok: false, code: "CONFLICT" });
  }
  expect(await discardedSnapshots(appData)).toEqual([]);
  expect(await read(file)).toBe(externalB);

  // 2) 許可範囲外: Workspace 外のファイル（直接パス・生の ../ と ..\ 走査）は一致する版・通常保存（keepExternal: false）・新規作成でも OUT_OF_SCOPE で拒否し、退避も作成・上書きもしない。
  const outsideDir = await tempDir("quiet-e2e-outside-");
  try {
    const outsideFile = path.join(outsideDir, "outside.md");
    const outsideName = path.basename(outsideDir);
    // ORIGINAL と同じ内容にして revA のハッシュを一致させ、ハッシュ照合ではなくスコープ検査で拒否されることを確かめる。
    await writeFile(outsideFile, ORIGINAL);
    // path.join を使うと Node 側で .. が正規化されてしまうため、生の .. を含む文字列のまま IPC に渡す。
    const traversalSlashPath = `${workspace}/../${outsideName}/outside.md`;
    const traversalBackslashPath = `${workspace}\\..\\${outsideName}\\outside.md`;
    expect(traversalSlashPath).toContain("/../");
    expect(traversalBackslashPath).toContain("\\..\\");
    expect(traversalSlashPath).not.toBe(outsideFile);
    expect(traversalBackslashPath).not.toBe(outsideFile);
    expect(path.resolve(traversalSlashPath)).toBe(outsideFile);
    expect(path.resolve(traversalBackslashPath)).toBe(outsideFile);

    for (const target of [outsideFile, traversalSlashPath, traversalBackslashPath]) {
      const outOfScopeBackup = await invokeTauri<void>(app.page, "backup_external_revision", {
        path: target,
        expected: revA,
      });
      expect(outOfScopeBackup).toEqual({ ok: false, code: "OUT_OF_SCOPE" });

      for (const keepExternal of [true, false]) {
        const outOfScopeSave = await invokeTauri<DiskRevision>(app.page, "save_document", {
          input: {
            path: target,
            content: "outside overwrite attempt",
            lineEnding: "lf",
            hasBom: false,
            expectedRevision: revA,
            keepExternal,
          },
        });
        expect(outOfScopeSave).toEqual({ ok: false, code: "OUT_OF_SCOPE" });
      }
    }

    const newOutsideName = "new-outside.md";
    const outsideNewFile = path.join(outsideDir, newOutsideName);
    const traversalNewSlashPath = `${workspace}/../${outsideName}/${newOutsideName}`;
    const traversalNewBackslashPath = `${workspace}\\..\\${outsideName}\\${newOutsideName}`;
    expect(traversalNewSlashPath).toContain("/../");
    expect(traversalNewBackslashPath).toContain("\\..\\");
    expect(path.resolve(traversalNewSlashPath)).toBe(outsideNewFile);
    expect(path.resolve(traversalNewBackslashPath)).toBe(outsideNewFile);

    for (const target of [outsideNewFile, traversalNewSlashPath, traversalNewBackslashPath]) {
      const outOfScopeCreate = await invokeTauri<DiskRevision>(app.page, "save_document", {
        input: {
          path: target,
          content: "outside create attempt",
          lineEnding: "lf",
          hasBom: false,
          expectedRevision: null,
          keepExternal: false,
        },
      });
      expect(outOfScopeCreate).toEqual({ ok: false, code: "OUT_OF_SCOPE" });
    }

    expect(await discardedSnapshots(appData)).toEqual([]);
    expect(await readFile(outsideFile)).toEqual(Buffer.from(ORIGINAL, "utf8"));
    expect(await readdir(outsideDir)).toEqual(["outside.md"]);
  } finally {
    await rm(outsideDir, { recursive: true, force: true, maxRetries: 5 });
  }
});
