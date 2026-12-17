/**
 * 実ファイル IO（acceptance-criteria.md J / K / N）。
 *
 * ブラウザ版の E2E ではメモリ上のフォールバックしか触れないため、
 * ディスク上の結果が仕様どおりかはここで確かめる。
 */
import { readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "./fixtures";

const read = (file: string) => readFile(file, "utf8");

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
    await expect(app.dirtyDot).toBeVisible();
    await expect(app.dirtyDot).toHaveCount(0);

    await expect.poll(() => read(file)).toContain("second line");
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
