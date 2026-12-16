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
    await expect(app.dirtyDot).toHaveCount(0);
    await expect.poll(() => read(file)).toBe("# Note\n\ninserted outside\nfirst line!\n");
  });

  test("AC-J-15 AC-K-2: 自分の保存は外部変更として扱わず、その後の外部変更は読み直す", async ({ app, workspace }) => {
    const file = path.join(workspace, "note.md");
    await app.openNote("note.md");
    await app.focusEditorEnd();
    await app.page.keyboard.type("mine");
    await expect(app.dirtyDot).toHaveCount(0);
    await expect.poll(() => read(file)).toBe("# Note\n\nfirst line\nmine");
    // 自分の保存で Banner（外部変更・競合）を出さない。
    await expect(app.page.getByRole("alert")).toHaveCount(0);

    await writeFile(file, "# Note\n\nchanged outside\n");
    await expect(app.editor).toContainText("changed outside");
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
