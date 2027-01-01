/**
 * 実ファイル IO（acceptance-criteria.md J / K / N）。
 *
 * ブラウザ版の E2E ではメモリ上のフォールバックしか触れないため、
 * ディスク上の結果が仕様どおりかはここで確かめる。
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { notices, watchNotices, type QuietApp } from "../e2e/fixtures";
import { expect, test } from "./fixtures";

const read = (file: string) => readFile(file, "utf8");

/** Windows の共有モードで読書きは許し、原子的な置換だけを拒む。標準入力を閉じて解除する。 */
async function withReplacementLocked(file: string, run: () => Promise<void>) {
  const lock = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `
    $ErrorActionPreference = 'Stop'
    $stream = [IO.File]::Open($env:QUIET_LOCK_FILE, 'Open', 'Read', 'ReadWrite')
    try {
      [Console]::WriteLine('locked')
      [Console]::ReadLine() | Out-Null
    } finally { $stream.Dispose() }
  `], { env: { ...process.env, QUIET_LOCK_FILE: file }, windowsHide: true });
  const closed = once(lock, "close");
  try {
    const ready = await Promise.race([once(lock.stdout, "data"), closed]);
    expect(String(ready[0]).trim()).toBe("locked");
    await run();
  } finally {
    lock.stdin.end();
    await closed;
  }
}

test("AC-J-4: 自動保存オフでも Ctrl+S で実ファイルを更新する", async ({ app, workspace }) => {
  const file = path.join(workspace, "note.md");
  const original = await read(file);
  await app.openNote("note.md");
  await app.setAutosave(false);
  await app.focusEditorEnd();
  await app.page.keyboard.type("manual");
  await expect(app.dirtyDot).toBeVisible();
  expect(await read(file)).toBe(original);
  await app.page.keyboard.press("Control+s");
  await expect(app.dirtyDot).toHaveCount(0);
  await expect(app.page.getByRole("alert")).toHaveCount(0);
  expect(await read(file)).toBe(original + "manual");
});

test.describe("保存失敗時の終了", () => {
  test.use({ workspaceFiles: { "note.md": "original" } });

  test("AC-J-6 AC-J-7 AC-J-8: 保存失敗で終了を取り消し、ロック解除後に再試行して通常終了する", async ({ app, workspace, restart }) => {
    const file = path.join(workspace, "note.md");
    const close = app.page.getByRole("button", { name: "閉じる", exact: true });
    const banner = app.page.getByRole("alert");
    await app.openNote("note.md");
    await app.setAutosave(false);
    await withReplacementLocked(file, async () => {
      await app.replaceBody("未保存の本文");
      await expect(app.dirtyDot).toBeVisible();
      await close.click();
      const dialog = app.page.getByRole("dialog", { name: "「note.md」を保存できません" });
      await dialog.getByRole("button", { name: "キャンセル" }).click();
      await expect(dialog).toHaveCount(0);
      await expect(banner.getByRole("button", { name: "再試行" })).toBeVisible();
      await expect(app.editor).toHaveText("未保存の本文");
      await expect(app.noteRow("note.md").getByRole("img", { name: "保存に問題があります" })).toBeVisible();
      expect(await read(file)).toBe("original");
    });
    await banner.getByRole("button", { name: "再試行" }).click();
    await expect(banner).toHaveCount(0);
    await expect(app.breadcrumb.locator(".breadcrumb-dot")).toHaveCount(0);
    expect(await read(file)).toBe("未保存の本文");
    const reopened = await restart("close", async () => {
      expect(await read(file)).toBe("未保存の本文");
    });
    await expect(reopened.editor).toHaveText("未保存の本文");
    await expect(reopened.page.getByRole("alert")).toHaveCount(0);
  });
});

// WebView2 に CDP で合成した変換を渡す。Microsoft IME の実キー操作は test-strategy.md §5 で別途確認する。
for (const action of ["確定", "取消"] as const) {
  test(`AC-C-2 AC-J-3: 合成 IME の変換中は未確定文字を保存せず、${action}後の本文だけを残す`, async ({ app, workspace }) => {
    const file = path.join(workspace, "note.md");
    const original = await read(file);
    await app.openNote("note.md");
    await app.focusEditorEnd();
    const cdp = await app.page.context().newCDPSession(app.page);
    await app.page.clock.install({ time: new Date("2026-12-01T09:00:00") });
    await app.page.clock.pauseAt(new Date("2026-12-01T10:00:00"));
    // 先行入力がディスクに届いても、保存応答はまだ WebView2 に届いていないことがある。
    await app.page.keyboard.type("!");
    await cdp.send("Input.imeSetComposition", { text: "にほん", selectionStart: 3, selectionEnd: 3 });
    await expect(app.editor).toContainText("!にほん");
    await app.page.clock.runFor(1_000);
    await expect.poll(() => read(file)).toBe(original + "!");
    await expect(app.editor).toContainText("!にほん");
    await expect(app.dirtyDot).toBeVisible();

    if (action === "確定") {
      await cdp.send("Input.insertText", { text: "日本" });
    } else {
      await cdp.send("Input.imeSetComposition", { text: "", selectionStart: 0, selectionEnd: 0 });
    }
    // 未保存印は saving 中も出る。確定後に先行保存の応答が届くと、その時点から
    // 700ms 後に再予約されるため、完了を待つ間も仮想時計を進める。
    const expectSaved = async (text: string) => {
      await expect.poll(async () => {
        await app.page.clock.runFor(1_000);
        return app.dirtyDot.count();
      }, { timeout: 5_000 }).toBe(0);
      await expect(app.page.getByRole("alert")).toHaveCount(0);
      expect(await read(file)).toBe(text);
    };
    const suffix = action === "確定" ? "!日本" : "!";
    await expectSaved(original + suffix);
    await expect(app.editor.locator(".cm-line").last()).toHaveText(suffix);
    // 取消でも次の入力が保存され、変換途中の文字が復活しない。
    await app.page.keyboard.type("?");
    await expectSaved(original + suffix + "?");
  });
}

test.describe("CRLF + BOM の文書", () => {
  test.use({
    workspaceFiles: {
      "crlf.md": Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from("# Windows note\r\n\r\nfirst line\r\n", "utf8"),
      ]),
    },
  });

  test("AC-J-3 AC-J-9 AC-J-10 AC-J-11: 自動保存はディスクへ書き、改行コードと BOM を保ち、他の行を整形しない", async ({ app, workspace }) => {
    const file = path.join(workspace, "crlf.md");
    await app.openNote("crlf.md");
    await expect(app.page.getByRole("contentinfo")).toContainText("CRLF");

    await app.focusEditorEnd();
    await app.page.keyboard.type("second line");
    // 入力が届いた（点が出た）のを見てから、保存の結果をディスクの中身で待ち、そのあとで点が消えたことを見る（G-029）。
    await expect(app.dirtyDot).toBeVisible();
    await expect.poll(() => read(file)).toContain("second line");
    await expect(app.dirtyDot).toHaveCount(0);

    const bytes = await readFile(file);
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(bytes.subarray(3).toString("utf8")).toBe(
      "# Windows note\r\n\r\nfirst line\r\nsecond line",
    );
  });
});

test.describe("LF の文書", () => {
  test.use({ workspaceFiles: { "note.md": "# Note\n\nfirst line\n" } });

  test("AC-K-1 AC-K-2: clean な文書を外で書き換えると読み直す", async ({ app, workspace }) => {
    const file = path.join(workspace, "note.md");
    await app.openNote("note.md");
    await expect(app.editor).toContainText("first line");

    await writeFile(file, "# Note\n\nchanged outside\n");
    await expect(app.editor).toContainText("changed outside");
    await expect(app.dirtyDot).toHaveCount(0);
    await expect(app.page.getByRole("alert")).toHaveCount(0);
  });

  test("AC-K-2 AC-K-7: 外で書き換わって読み直しても、カーソルは同じ文字の上に残り、次の入力で外部変更を消さない", async ({ app, workspace }) => {
    const file = path.join(workspace, "note.md");
    await app.openNote("note.md");
    await app.editor.click();
    await app.page.keyboard.press("Control+End");
    await app.page.keyboard.press("ArrowUp");
    await app.page.keyboard.press("End");
    const status = app.page.getByRole("contentinfo");
    await expect(status).toContainText("Ln 3, Col 11");

    await writeFile(file, "# Note\n\ninserted outside\nfirst line\n");
    await expect(app.editor).toContainText("inserted outside");
    // "first line" の行末のまま、行番号だけずれる。
    await expect(status).toContainText("Ln 4, Col 11");
    await expect(app.editor).toBeFocused();

    await app.page.keyboard.type("!");
    // 入力が届いた（点が出た）のを見てから、保存の結果をディスクの中身で待つ（G-029）。
    await expect(app.dirtyDot).toBeVisible();
    await expect.poll(() => read(file)).toBe("# Note\n\ninserted outside\nfirst line!\n");
    await expect(app.dirtyDot).toHaveCount(0);
  });

  test("AC-J-15 AC-K-2: 自分の保存は外部変更として扱わず、外部で B から保存時の A に戻しても読み直す", async ({ app, workspace }) => {
    const file = path.join(workspace, "note.md");
    await app.openNote("note.md");
    await app.focusEditorEnd();
    await app.page.keyboard.type("mine");
    // 入力が届いた（点が出た）のを見てから、保存の結果をディスクの中身で待ち、そのあとで点が消えたことを見る。
    // 入力の直後に点が無いことだけを待つと、点が出る前に空振りで通るか、自動保存の 700ms と保存の IO を
    // 1 つの待ちに押し込む（run 50064255930、G-029）。
    await expect(app.dirtyDot).toBeVisible();
    await expect.poll(() => read(file)).toBe("# Note\n\nfirst line\nmine");
    await expect(app.dirtyDot).toHaveCount(0);
    const saved = await readFile(file);
    // 自分の保存で Banner（外部変更・競合）を出さない。
    await expect(app.page.getByRole("alert")).toHaveCount(0);

    await writeFile(file, "# Note\n\nchanged outside\n");
    await expect(app.editor).toContainText("changed outside");
    await expect(app.dirtyDot).toHaveCount(0);

    // B が画面に届いてから、自己保存時と同じバイト列 A を同じパスに戻す。
    await writeFile(file, saved);
    await expect(app.editor).toContainText("mine");
    await expect(app.dirtyDot).toHaveCount(0);
    await expect(app.page.getByRole("alert")).toHaveCount(0);
    await app.focusEditorEnd();
    await app.page.keyboard.type("!");
    await expect(app.dirtyDot).toBeVisible();
    await expect.poll(() => read(file)).toBe("# Note\n\nfirst line\nmine!");
    await expect(app.dirtyDot).toHaveCount(0);
  });

  test.describe("フォルダを切り替えて戻ったとき", () => {
    test.use({ extraWorkspaces: { "second-ws": { "other-note.md": "# Other\n" } } });

    test("AC-J-15 AC-K-2: 監視が止まっているあいだに B になった文書を開き直したあと、保存時の A に戻しても読み直す", async ({ app, workspace }) => {
      const file = path.join(workspace, "note.md");
      const switchTo = async (name: string, note: string) => {
        await app.tree.getByRole("button", { name: "Workspace を切り替える" }).click();
        await app.page
          .getByRole("menu", { name: "Workspace" })
          .getByRole("menuitem", { name: new RegExp(name) })
          .click();
        await expect(app.noteRow(note)).toBeVisible();
      };

      await app.openNote("note.md");
      await app.focusEditorEnd();
      await app.page.keyboard.type("mine");
      await expect(app.dirtyDot).toBeVisible();
      await expect.poll(() => read(file)).toBe("# Note\n\nfirst line\nmine");
      await expect(app.dirtyDot).toHaveCount(0);
      const saved = await readFile(file);

      // 別のフォルダを開くと元のフォルダの監視は止まるので、B は通知されない。戻って開いた読み込みだけが B を知る（#78）。
      // フォルダを切り替えても文書は開いたままなので、別の文書へ替えてから B を書き、戻ったときに読み込ませる。
      await switchTo("second-ws", "other-note.md");
      await app.openNote("other-note.md");
      await expect(app.editor).toContainText("Other");
      await writeFile(file, "# Note\n\nchanged outside\n");
      await switchTo(path.basename(workspace), "note.md");
      await app.openNote("note.md");
      await expect(app.editor).toContainText("changed outside");

      await writeFile(file, saved);
      await expect(app.editor).toContainText("mine");
      await expect(app.dirtyDot).toHaveCount(0);
      await expect(app.page.getByRole("alert")).toHaveCount(0);
      await app.focusEditorEnd();
      await app.page.keyboard.type("!");
      await expect(app.dirtyDot).toBeVisible();
      await expect.poll(() => read(file)).toBe("# Note\n\nfirst line\nmine!");
      await expect(app.dirtyDot).toHaveCount(0);
    });
  });

  test("AC-K-3 AC-K-4: dirty な文書を外で書き換えても上書きせず、競合として知らせる", async ({ app, workspace }) => {
    const file = path.join(workspace, "note.md");
    await app.openNote("note.md");
    await app.focusEditorEnd();
    await app.page.keyboard.type("local edit");
    // 自動保存（700ms）より先に外で書き換える。watcher の通知と保存時の revision 照合の
    // どちらが先に気付いても競合になる。
    await writeFile(file, "# Note\n\nexternal edit\n");

    await expect(app.page.getByRole("alert")).toBeVisible();
    await expect(app.editor).toContainText("local edit");
    // ディスクの外部変更は消されていない。
    expect(await read(file)).toBe("# Note\n\nexternal edit\n");
  });

  test("ADR-041: 外部削除後に同名ファイルが再作成（Created）されると、下書きを保ったまま競合バナーへ移り選択できる", async ({
    app,
    workspace,
  }) => {
    const file = path.join(workspace, "note.md");
    const banner = app.page.getByRole("alert");
    await app.openNote("note.md");
    await app.setAutosave(false);
    await app.replaceBody("未保存の下書き");
    await expect(app.dirtyDot).toBeVisible();

    // 1. 原本を外部削除し、実ファイル監視の Removed 通知で missing バナーが出るのを因果順で待つ（G-029）。
    await rm(file);
    await expect(banner).toContainText("このファイルはエディタの外で削除されました。");
    await expect(app.editor).toHaveText("未保存の下書き");

    // 2. 同名ファイルを外で再作成し、実ファイル監視の Created 通知→App.tsx→DocumentService を通って競合へ移るのを待つ。
    const recreated = "# Note\n\nrecreated outside\n";
    await writeFile(file, recreated);
    await expect(banner).toContainText("このファイルはエディタの外で変更されました。");
    await expect(banner.getByRole("button", { name: "自分の変更を残す" })).toBeVisible();
    await expect(app.editor).toHaveText("未保存の下書き");
    expect(await read(file)).toBe(recreated);

    // 3. 「自分の変更を残す」で下書きを保存でき、再作成版も履歴退避を経て解消する。
    await banner.getByRole("button", { name: "自分の変更を残す" }).click();
    await expect(banner).toHaveCount(0);
    await expect.poll(() => read(file)).toBe("未保存の下書き");
    await expect(app.dirtyDot).toHaveCount(0);
  });

  test("AC-N-3 AC-N-8: タイトル欄で Rename するとファイル名が変わり、Archive はファイルを動かさない", async ({ app, workspace }) => {
    await app.openNote("note.md");
    await app.titleInput.fill("Renamed note");
    await app.titleInput.press("Enter");
    await expect(app.noteRow("Renamed note.md")).toBeVisible();
    await expect.poll(async () => (await readdir(workspace)).filter((f) => f.endsWith(".md"))).toEqual([
      "Renamed note.md",
    ]);

    await app.noteRow("Renamed note.md").click({ button: "right" });
    await app.page.getByRole("menuitem", { name: "アーカイブ", exact: true }).click();
    await expect(app.noteRow("Renamed note.md")).toHaveCount(0);

    // 論理 Archive（U-005）。ファイルはそのまま、.quiet/workspace.json に記録される。
    expect(await readdir(workspace)).toContain("Renamed note.md");
    await expect
      .poll(async () => JSON.parse(await read(path.join(workspace, ".quiet", "workspace.json"))).archived)
      .toEqual(["Renamed note.md"]);
  });
});

test.describe("Front Matter を持つ文書の Rename", () => {
  const ORIGINAL = [
    "---",
    "title: Keep This Frontmatter Title",
    "tags:",
    "  - notes",
    "---",
    "",
    "# Heading",
    "",
    "body text",
    "",
  ].join("\n");

  test.use({
    workspaceFiles: {
      "frontmatter-note.md": ORIGINAL,
      "existing.md": "# Existing\n",
    },
  });

  test("AC-N-1 AC-N-2 AC-N-4 AC-N-5: 右クリックから Rename しても frontmatter.title は変わらず、不正な名前は Inline error で元に戻る", async ({
    app,
    workspace,
  }) => {
    await app.noteRow("frontmatter-note.md").click({ button: "right" });
    await app.page.locator(".context-menu").getByRole("menuitem", { name: "名前を変更" }).click();
    await expect(app.titleInput).toBeFocused();
    await expect(app.titleInput).toHaveValue("frontmatter-note");

    // 予約名・禁止文字・同名衝突は Inline error を出し、タイトルとディスク上のファイルを変えない。
    for (const bad of ["con", "a/b", "existing"]) {
      await app.titleInput.click();
      await app.titleInput.fill(bad);
      await app.titleInput.press("Enter");

      await expect(app.page.locator(".title-error")).toBeVisible();
      await expect(app.titleInput).toHaveValue("frontmatter-note");
      await expect(app.noteRow("frontmatter-note.md")).toBeVisible();
      expect((await readdir(workspace)).filter((f) => f.endsWith(".md")).sort()).toEqual([
        "existing.md",
        "frontmatter-note.md",
      ]);
    }

    // 正常な Rename ではファイル名だけ変わり、ディスク上の frontmatter.title を含む中身は不変。
    await app.titleInput.click();
    await app.titleInput.fill("renamed-frontmatter");
    await app.titleInput.press("Enter");

    await expect(app.page.locator(".title-error")).toHaveCount(0);
    await expect(app.noteRow("renamed-frontmatter.md")).toBeVisible();
    await expect(app.noteRow("frontmatter-note.md")).toHaveCount(0);
    await expect
      .poll(async () => (await readdir(workspace)).filter((f) => f.endsWith(".md")).sort())
      .toEqual(["existing.md", "renamed-frontmatter.md"]);
    expect(await read(path.join(workspace, "renamed-frontmatter.md"))).toBe(ORIGINAL);
  });
});

test.describe("フォーカス・タイプライター・集中表示（ADR-034）", () => {
  test.use({ workspaceFiles: { "note.md": "# Note\n\nfirst line\n\nsecond paragraph\n" } });

  test("AC-Q-13 AC-Q-14: 切り替えは設定ファイルへ保存され、ノートのファイルは変えない", async ({ app, workspace }) => {
    const file = path.join(workspace, "note.md");
    const before = await readFile(file);
    await app.openNote("note.md");
    await app.focusEditorEnd();

    await app.page.keyboard.press("F8");
    await expect(app.page.locator(".cm-line.cm-focus-dim").first()).toBeAttached();
    await app.page.keyboard.press("F9");
    await app.page.keyboard.press("Control+Shift+Period");
    await expect(app.page.locator(".app")).toHaveAttribute("data-zen", "true");

    const settings = path.join(process.env.APPDATA ?? "", "com.quiet-md.e2e", "settings.json");
    await expect
      .poll(async () => JSON.parse(await read(settings).catch(() => "{}")))
      .toMatchObject({ focusMode: true, typewriterMode: true, zenMode: true });
    expect(await readFile(file)).toEqual(before);
    await expect(app.dirtyDot).toHaveCount(0);
  });
});

test.describe("変更履歴と競合の差分（v0.3.0）", () => {
  test.use({ workspaceFiles: { "note.md": "開いたときの本文" } });

  /** Command Palette から今の文書の変更履歴を開く。 */
  async function openHistory(app: QuietApp) {
    await app.page.keyboard.press("Control+k");
    await app.page.keyboard.type(">変更履歴");
    await app.page.keyboard.press("Enter");
    const dialog = app.page.getByRole("dialog", { name: "変更履歴" });
    await expect(dialog.getByRole("listbox")).toBeFocused();
    return dialog;
  }

  for (const { action, kept, label, result } of [
    { action: "ディスクから再読込", kept: "自分の本文", label: "保存されなかった変更（破棄）", result: "外の本文" },
    { action: "自分の変更を残す", kept: "外の本文", label: "外で変更された版", result: "自分の本文" },
  ]) {
    test(`AC-T-14 AC-T-7: 競合を「${action}」で解いて残した本文を、実ファイルの変更履歴から比べて戻せる`, async ({ app, workspace }) => {
      const file = path.join(workspace, "note.md");
      await app.openNote("note.md");
      await app.setAutosave(false);
      await app.replaceBody("自分の本文");
      await expect(app.dirtyDot).toBeVisible();
      await writeFile(file, "外の本文");
      const banner = app.page.getByRole("alert");
      await banner.getByRole("button", { name: action }).click();
      await expect(banner).toHaveCount(0);
      await expect(app.editor).toHaveText(result);
      await expect.poll(() => read(file)).toBe(result);
      await expect(app.dirtyDot).toHaveCount(0);

      const dialog = await openHistory(app);
      await dialog.getByRole("option").filter({ hasText: label }).click();
      const compare = app.page.getByRole("region", { name: /と比べています$/ });
      await expect(compare.locator(".compare-line--theirs")).toContainText(kept);
      await expect(compare.locator(".compare-line--mine")).toContainText(result);
      await compare.getByRole("button", { name: "この版に戻す" }).click();
      await expect(app.editor).toHaveText(kept);
    });
  }

  test("AC-R-3: 版を残す・起動時に古い版を掃除する・履歴を書けないあいだも、画面に何も出さず保存を続ける", async ({
    app,
    appData,
    restart,
    workspace,
  }) => {
    const file = path.join(workspace, "note.md");
    const history = path.join(appData, "history");
    const versions = async () =>
      (await readdir(history, { recursive: true }).catch(() => [])).filter((name) => name.endsWith(".md"));
    const saveQuietly = async (target: QuietApp, text: string) => {
      await target.replaceBody(text);
      await expect(target.dirtyDot).toBeVisible();
      await expect.poll(() => read(file)).toBe(text);
      await expect(target.dirtyDot).toHaveCount(0);
      expect(await notices(target.page)).toEqual([]);
    };

    await watchNotices(app.page);
    await app.openNote("note.md");
    await saveQuietly(app, "版を残す保存");
    await expect.poll(async () => (await versions()).length).toBeGreaterThan(0);

    // 起動時の掃除: 最後の版より 40 日前の版が消える。
    let old = "";
    const cleaned = await restart("close", async () => {
      const [name] = await versions();
      const at = Date.now() - 40 * 24 * 60 * 60 * 1000;
      old = path.join(history, path.dirname(name!), path.basename(name!).replace(/^\d+-[a-z]+-/, `${at}-save-`));
      await writeFile(old, "40 日前の本文");
    });
    await watchNotices(cleaned.page);
    await expect.poll(() => access(old).then(() => true, () => false)).toBe(false);
    await saveQuietly(cleaned, "掃除のあとの保存");

    // 履歴の置き場所をファイルでふさぎ、版を 1 つも書けなくする。
    const blocked = await restart("close", async () => {
      await rm(history, { recursive: true, force: true });
      await writeFile(history, "");
    });
    await watchNotices(blocked.page);
    await saveQuietly(blocked, "履歴を書けないときの保存");
    // 失敗を知らせるのは、自分で開いた一覧の先頭だけ。
    await expect(await openHistory(blocked)).toContainText("一部の版を残せませんでした");
  });
});

test.describe("Front Matter の境界と保存（#129・#131）", () => {
  const BOUNDARY_INITIAL = [
    "---",
    "custom: keep",
    "memo: precious",
    "---",
    "body",
    "KEEP THIS LINE",
    "end",
  ].join("\n");
  const BOUNDARY_MOVED = [
    "---",
    "custom: keep",
    "---",
    "memo: precious",
    "---",
    "body",
    "KEEP THIS LINE",
    "end",
  ].join("\n");
  const NO_EOL_DASH = "---\ncustom: old # keep me\n---";
  const NO_EOL_DOT = "---\ncustom: old # keep me\n...";
  const NO_EOL_CRLF = "---\r\ncustom: old # keep me\r\n---";

  test.use({
    workspaceFiles: {
      "boundary.md": BOUNDARY_INITIAL,
      "no-eol-dash.md": NO_EOL_DASH,
      "no-eol-dot.md": NO_EOL_DOT,
      "no-eol-crlf.md": Buffer.from(NO_EOL_CRLF, "utf8"),
    },
  });

  test("AC-G-11: Raw で Front Matter の境界を動かして保存したあと、本文へ追記して Undo・Redo しても行が消えない", async ({
    app,
    workspace,
  }) => {
    const file = path.join(workspace, "boundary.md");
    await app.openNote("boundary.md");
    await app.setAutosave(false);

    await app.metadataSummary.click();
    await app.page.getByRole("tab", { name: "Raw" }).click();
    const raw = app.page.getByRole("textbox", { name: "YAML front matter" });
    await raw.click();
    await raw.press("Control+Home");
    await raw.press("End");
    await raw.press("Enter");
    await app.page.keyboard.type("---");
    // 入力が届いた（点が出た）のを見てから保存し、ディスクの中身→点が消えた順で待つ（G-029）。
    await expect(app.dirtyDot).toBeVisible();
    await app.page.keyboard.press("Control+s");
    await expect.poll(() => read(file)).toBe(BOUNDARY_MOVED);
    await expect(app.dirtyDot).toHaveCount(0);
    await expect(app.page.getByRole("alert")).toHaveCount(0);

    await app.focusEditorEnd();
    await app.page.keyboard.insertText(" extra");
    await expect(app.dirtyDot).toBeVisible();
    await app.page.keyboard.press("Control+s");
    await expect.poll(() => read(file)).toBe(`${BOUNDARY_MOVED} extra`);
    await expect(app.dirtyDot).toHaveCount(0);

    await app.page.keyboard.press("Control+z");
    await expect(app.dirtyDot).toBeVisible();
    await app.page.keyboard.press("Control+s");
    await expect.poll(() => read(file)).toBe(BOUNDARY_MOVED);
    await expect(app.dirtyDot).toHaveCount(0);

    await app.page.keyboard.press("Control+y");
    await expect(app.dirtyDot).toBeVisible();
    await app.page.keyboard.press("Control+s");
    await expect.poll(() => read(file)).toBe(`${BOUNDARY_MOVED} extra`);
    await expect(app.dirtyDot).toHaveCount(0);
    await expect(app.page.getByRole("alert")).toHaveCount(0);
  });

  test("AC-G-11 AC-G-12: 末尾改行なしの Front Matter だけの文書へ a→保存→b→保存しても YAML が消えず、Undo で改行なしに戻る", async ({
    app,
    workspace,
  }) => {
    await app.setAutosave(false);

    for (const [name, yaml] of [
      ["no-eol-dash.md", NO_EOL_DASH],
      ["no-eol-dot.md", NO_EOL_DOT],
    ] as const) {
      const file = path.join(workspace, name);
      await app.openNote(name);
      await app.focusEditorEnd();

      await app.page.keyboard.type("a");
      await expect(app.dirtyDot).toBeVisible();
      await app.page.keyboard.press("Control+s");
      await expect.poll(() => read(file)).toBe(`${yaml}\na`);
      await expect(app.dirtyDot).toHaveCount(0);
      await expect(app.page.getByRole("alert")).toHaveCount(0);

      // 選択移動で CodeMirror の履歴グループを分け、Undo が 1 文字ずつ戻るようにする。
      await app.page.keyboard.press("ArrowLeft");
      await app.page.keyboard.press("ArrowRight");
      await app.page.keyboard.type("b");
      await expect(app.dirtyDot).toBeVisible();
      await app.page.keyboard.press("Control+s");
      await expect.poll(() => read(file)).toBe(`${yaml}\nab`);
      await expect(app.dirtyDot).toHaveCount(0);

      await app.page.keyboard.press("Control+z");
      await expect(app.dirtyDot).toBeVisible();
      await app.page.keyboard.press("Control+s");
      await expect.poll(() => read(file)).toBe(`${yaml}\na`);
      await expect(app.dirtyDot).toHaveCount(0);

      await app.page.keyboard.press("Control+z");
      await expect(app.dirtyDot).toBeVisible();
      await app.page.keyboard.press("Control+s");
      await expect.poll(() => read(file)).toBe(yaml);
      await expect(app.dirtyDot).toHaveCount(0);

      await app.page.keyboard.press("Control+y");
      await app.page.keyboard.press("Control+y");
      await expect(app.dirtyDot).toBeVisible();
      await app.page.keyboard.press("Control+s");
      await expect.poll(() => read(file)).toBe(`${yaml}\nab`);
      await expect(app.dirtyDot).toHaveCount(0);
    }

    // 自動保存オン + CRLF でも末尾改行なし Front Matter を失わず、改行コードを保つ。
    await app.setAutosave(true);
    const crlfFile = path.join(workspace, "no-eol-crlf.md");
    await app.openNote("no-eol-crlf.md");
    await app.focusEditorEnd();
    await app.page.keyboard.type("a");
    await expect(app.dirtyDot).toBeVisible();
    await expect.poll(() => read(crlfFile)).toBe(`${NO_EOL_CRLF}\r\na`);
    await expect(app.dirtyDot).toHaveCount(0);

    await app.page.keyboard.type("b");
    await expect(app.dirtyDot).toBeVisible();
    await expect.poll(() => read(crlfFile)).toBe(`${NO_EOL_CRLF}\r\nab`);
    await expect(app.dirtyDot).toHaveCount(0);
    await expect(app.page.getByRole("alert")).toHaveCount(0);
  });
});
