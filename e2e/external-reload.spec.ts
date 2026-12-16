/**
 * 外部変更の読み直しの前後でカーソル・選択・スクロール位置を保つ（acceptance-criteria.md K / ADR-033）。
 *
 * ブラウザ版のフォールバックには file watcher が無いので、`window.__quietFallback.externalChange`
 * で「外で書き換わり、watcher が気付いた」ところまでを模す（開発サーバーでだけ生える）。
 * 位置は Status bar の `Ln / Col` で見る。
 */
import type { Page } from "@playwright/test";
import { expect, QuietApp, test } from "./fixtures";

const PATH = "/notes/scratch.md";

async function externalChange(page: Page, content: string): Promise<void> {
  await page.evaluate(
    ([path, text]) =>
      (
        window as unknown as {
          __quietFallback: { externalChange: (path: string, content: string) => void };
        }
      ).__quietFallback.externalChange(path!, text!),
    [PATH, content],
  );
}

function statusBar(page: Page) {
  return page.getByRole("contentinfo");
}

/** scratch.md を開き、外部変更で本文を `content` にしてから、指定した行末へカーソルを置く。 */
async function openWith(app: QuietApp, content: string, line: number): Promise<void> {
  await app.openNote("scratch.md");
  await externalChange(app.page, content);
  await expect(app.editor).toContainText(content.split("\n")[0]!);
  await app.editor.click();
  await app.page.keyboard.press("Control+Home");
  for (let i = 1; i < line; i++) await app.page.keyboard.press("ArrowDown");
  await app.page.keyboard.press("End");
}

for (const mode of ["Live", "Source"] as const) {
  test(`AC-K-2 AC-K-7: 外部変更で読み直してもカーソルは同じ文字の上に残り、次の入力は読み直した本文に足される（${mode}）`, async ({ app, page }) => {
    if (mode === "Source") await app.useSourceEditing();
    await openWith(app, "alpha\nbravo\ncharlie\n", 2);
    await expect(statusBar(page)).toContainText("Ln 2, Col 6");

    // 前に 1 行足される。カーソルは "bravo" の行末のまま、行番号だけずれる。
    await externalChange(page, "inserted\nalpha\nbravo\ncharlie\n");
    await expect(app.editor).toContainText("inserted");
    await expect(statusBar(page)).toContainText("Ln 3, Col 6");
    await expect(app.editor).toBeFocused();
    await expect(app.dirtyDot).toHaveCount(0);

    // 次の入力は読み直した本文に入り、外部変更を消さない。
    await page.keyboard.type("!");
    await expect(app.editor).toContainText("bravo!");
    await expect(app.dirtyDot).toHaveCount(0);

    // 保存された内容を確かめる（別文書へ移って戻る）。
    await app.openNote("editor-principles.md");
    await app.openNote("scratch.md");
    await expect(app.editor).toContainText("inserted");
    await expect(app.editor).toContainText("bravo!");
  });
}

test("AC-K-7: 本文が短くなってカーソルがはみ出すときは文末へ丸める", async ({ app, page }) => {
  await app.useSourceEditing();
  await openWith(app, "alpha\nbravo\ncharlie", 3);
  await expect(statusBar(page)).toContainText("Ln 3, Col 8");

  await externalChange(page, "alpha");
  await expect(app.editor).not.toContainText("charlie");
  await expect(statusBar(page)).toContainText("Ln 1, Col 6");
});

test("AC-K-7: 選択範囲を保ち、続けて打つと選択した語だけを置き換える", async ({ app, page }) => {
  await app.useSourceEditing();
  await openWith(app, "alpha\nbravo\ncharlie\n", 2);
  await page.keyboard.press("Home");
  await page.keyboard.press("Shift+End");

  await externalChange(page, "inserted\nalpha\nbravo\ncharlie\n");
  await expect(app.editor).toContainText("inserted");
  await page.keyboard.type("BRAVO");
  await expect(app.editor).toContainText("BRAVO");
  await expect(app.editor).not.toContainText("bravo");
  await expect(app.editor).toContainText("insertedalphaBRAVOcharlie");
});

test("AC-K-7: 読み直しの前後で Editor のスクロール位置を保つ", async ({ app, page }) => {
  await app.useSourceEditing();
  const lines = Array.from({ length: 200 }, (_, i) => `line ${i + 1}`);
  await openWith(app, `${lines.join("\n")}\n`, 150);
  await expect(statusBar(page)).toContainText("Ln 150, Col 9");

  const pane = page.locator(".editor-pane");
  const before = await pane.evaluate((el) => el.scrollTop);
  expect(before).toBeGreaterThan(0);

  // 画面より上の行を書き換える（行数は変えない）。
  lines[0] = "LINE 1 changed outside";
  await externalChange(page, `${lines.join("\n")}\n`);
  await expect(app.editor).toContainText("line 150");
  await expect(statusBar(page)).toContainText("Ln 150, Col 9");
  await expect.poll(() => pane.evaluate((el) => el.scrollTop)).toBe(before);
});

test("AC-K-4 AC-K-7: 競合を「ディスクから再読込」で解いてもカーソルの位置を保つ", async ({ app, page }) => {
  await app.useSourceEditing();
  await openWith(app, "alpha\nbravo\ncharlie\n", 2);
  // 自動保存（700ms）より先に外で書き換える → 競合。
  await page.keyboard.type("local");
  await externalChange(page, "inserted\nalpha\nbravo\ncharlie\n");
  const banner = page.getByRole("alert");
  await expect(banner).toBeVisible();
  await expect(app.editor).toContainText("bravolocal");

  await banner.getByRole("button", { name: "ディスクから再読込" }).click();
  await expect(banner).toHaveCount(0);
  await expect(app.editor).toContainText("inserted");
  await expect(app.editor).not.toContainText("local");
  // "bravolocal" の行末にいたカーソルは、読み直した "bravo" の行末へ。
  await expect(statusBar(page)).toContainText("Ln 3, Col 6");
  await expect(app.dirtyDot).toHaveCount(0);
});

for (const mode of ["Live", "Source"] as const) {
  test(`AC-K-3 AC-K-4: IME 変換中（未確定）に外部変更が届いても黙って再読込せず競合バナーで入力を保つ（${mode}）`, async ({
    app,
    page,
  }) => {
    if (mode === "Source") await app.useSourceEditing();
    await openWith(app, "alpha\n", 1);

    const cdp = await page.context().newCDPSession(page);
    for (const text of ["に", "にほ", "にほん", "にほんご", "にほんごのぶんしょう"]) {
      await cdp.send("Input.imeSetComposition", {
        text,
        selectionStart: text.length,
        selectionEnd: text.length,
      });
    }
    await expect(app.editor).toContainText("にほんごのぶんしょう");
    await expect(app.dirtyDot).toHaveCount(1);

    await externalChange(page, "alpha\nexternal\n");
    const banner = page.getByRole("alert");
    await expect(banner).toBeVisible();
    await expect(banner).toContainText("このファイルはエディタの外で変更されました");
    await expect(app.editor).toContainText("にほんごのぶんしょう");
  });

  test(`AC-J-16: IME 変換中（未確定）のまま別ノートへ切り替えて戻っても入力が失われない（${mode}）`, async ({
    app,
    page,
  }) => {
    if (mode === "Source") await app.useSourceEditing();
    await openWith(app, "alpha\n", 1);

    const cdp = await page.context().newCDPSession(page);
    for (const text of ["に", "にほ", "にほんご"]) {
      await cdp.send("Input.imeSetComposition", {
        text,
        selectionStart: text.length,
        selectionEnd: text.length,
      });
    }
    await expect(app.editor).toContainText("にほんご");

    await app.openNote("editor-principles.md");
    await app.openNote("scratch.md");
    await expect(app.editor).toContainText("にほんご");
  });
}
