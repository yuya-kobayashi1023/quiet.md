/**
 * 変更履歴（ADR-037 §4）。入口 → 一覧 → 比べる → 戻すを、実ブラウザのフォーカスとキー操作で通す。
 * 戻す条件（残せないとき・問題のあるとき・BOM / 改行コード）は src/app/history.test.tsx で確かめる。
 */
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

/** 版の時刻（「5 分前」）を固定するため、時計を決めた時刻から進める。 */
async function seedHistory(page: Page, path: string, content: string): Promise<void> {
  await page.clock.install({ time: new Date("2026-12-01T09:00:00") });
  await page.evaluate(
    ([p, at, text]) =>
      (
        window as unknown as { __quietFallback: { seedHistory: (path: string, version: unknown) => void } }
      ).__quietFallback.seedHistory(p, { at, trigger: "save", content: text }),
    [path, new Date("2026-12-01T08:55:00").getTime(), content] as const,
  );
}

const list = (page: Page) => page.getByRole("dialog", { name: "変更履歴" }).getByRole("listbox");

test("AC-S-7 AC-S-8 AC-S-9: Command Palette からキーボードだけで版を選び、戻して Ctrl+Z で取り消せる", async ({ app, page }) => {
  await app.noteRow("scratch.md").click();
  await expect(app.titleInput).toHaveValue("scratch");
  await app.editor.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("今の本文");
  await page.keyboard.press("ControlOrMeta+s");
  await expect(app.dirtyDot).toHaveCount(0);
  await seedHistory(page, "/notes/scratch.md", "昔の本文");

  await page.keyboard.press("ControlOrMeta+k");
  await page.keyboard.type(">変更履歴");
  await page.keyboard.press("Enter");
  await expect(list(page)).toBeFocused();
  const row = list(page).getByRole("option");
  await expect(row).toHaveText(["5 分前保存+1 / −1 字"]);
  await page.keyboard.press("Enter");

  const compare = page.getByRole("region", { name: "5 分前の版と比べています" });
  await expect(compare).toBeFocused();
  await expect(compare.locator(".compare-line--theirs")).toContainText("昔の本文");
  await compare.getByRole("button", { name: "この版に戻す" }).click();

  await expect(compare).toHaveCount(0);
  await expect(app.editor).toBeFocused();
  await expect(app.editor).toHaveText("昔の本文");
  await expect(app.toast).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+z");
  await expect(app.editor).toHaveText("今の本文");
});

test("AC-S-7: Sidebar の行の Context Menu から、その文書の一覧を開き、Esc で Editor に戻る", async ({ app, page }) => {
  await seedHistory(page, "/notes/scratch.md", "昔の本文");
  await app.noteRow("scratch.md").click({ button: "right" });
  await page.getByRole("menuitem", { name: "変更履歴…" }).click();
  await expect(app.titleInput).toHaveValue("scratch");
  await expect(list(page)).toBeFocused();
  await expect(list(page).getByRole("option")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(list(page)).toHaveCount(0);
  await expect(app.editor).toBeFocused();
});

test("AC-S-9: Metadata を新設して Raw で足したあと、本文の Ctrl+Z は Raw の編集だけを戻し、古い Ctrl+Y は効かない", async ({ app, page }) => {
  await app.noteRow("scratch.md").click();
  await expect(app.titleInput).toHaveValue("scratch");
  await app.editor.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("my body");
  await page.keyboard.press("ControlOrMeta+s");
  await expect(app.dirtyDot).toHaveCount(0);
  await seedHistory(page, "/notes/scratch.md", "---\ncustom: old\n---\npast body");
  await page.keyboard.press("ControlOrMeta+k");
  await page.keyboard.type(">変更履歴");
  await page.keyboard.press("Enter");
  await list(page).getByRole("option").click();
  await page.getByRole("button", { name: "この版に戻す" }).click();
  await expect(app.editor).toHaveText("past body");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(app.editor).toHaveText("my body");

  await page.getByRole("button", { name: "その他" }).click();
  await page.getByRole("menuitem", { name: "Metadata を追加" }).click();
  await page.getByRole("button", { name: "メタデータ", exact: true }).click();
  await page.getByRole("tab", { name: "Raw" }).click();
  const raw = page.getByRole("textbox", { name: "YAML front matter" });
  const created = await raw.inputValue();
  await raw.fill(`${created}\nreviewer: alice # keep me`);
  await app.editor.click();
  await page.keyboard.press("ControlOrMeta+y");
  await expect(app.editor).toHaveText("my body");
  await expect(raw).toHaveValue(`${created}\nreviewer: alice # keep me`);
  await page.keyboard.press("ControlOrMeta+z");
  await expect(raw).toHaveValue(created);
  await expect(app.editor).toHaveText("my body");
});

/** 競合を banner の操作で解き、残した本文を一覧から取り出す（競合の差分と履歴の一覧の結合）。 */
for (const { action, kept, label, result } of [
  { action: "ディスクから再読込", kept: "自分の本文", label: "保存されなかった変更（破棄）", result: "外の本文" },
  { action: "自分の変更を残す", kept: "外の本文", label: "外で変更された版", result: "自分の本文" },
]) {
  test(`AC-T-14 AC-T-7: 競合を「${action}」で解くと、残した本文が変更履歴の一覧に並び、比べて戻せる`, async ({ app, page }) => {
    await app.setAutosave(false);
    await app.openNote("scratch.md");
    await app.replaceBody("自分の本文");
    await expect(app.dirtyDot).not.toHaveCount(0);
    await page.evaluate(() =>
      (
        window as unknown as { __quietFallback: { externalChange: (path: string, content: string) => void } }
      ).__quietFallback.externalChange("/notes/scratch.md", "外の本文"),
    );
    await page.getByRole("alert").getByRole("button", { name: action }).click();
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(app.editor).toHaveText(result);
    await expect(app.dirtyDot).toHaveCount(0);

    await page.keyboard.press("ControlOrMeta+k");
    await page.keyboard.type(">変更履歴");
    await page.keyboard.press("Enter");
    await expect(list(page).getByRole("option")).toHaveCount(1);
    await expect(list(page).getByRole("option")).toContainText(label);
    await page.keyboard.press("Enter");

    const compare = page.getByRole("region", { name: /と比べています$/ });
    await expect(compare.locator(".compare-line--theirs")).toContainText(kept);
    await expect(compare.locator(".compare-line--mine")).toContainText(result);
    await compare.getByRole("button", { name: "この版に戻す" }).click();
    await expect(app.editor).toHaveText(kept);
  });
}
