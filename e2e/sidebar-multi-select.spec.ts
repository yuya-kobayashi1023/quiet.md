/**
 * Sidebar の複数選択と一括操作（ADR-024）。
 * acceptance-criteria.md B-29〜B-32。
 */
import { expect, pauseClock, test } from "./fixtures";

test("AC-B-29 AC-B-30: Ctrl+クリックで 2 件選び Active 行と区別でき、範囲内の右クリックで一括メニュー・範囲外で 1 件のメニューになる", async ({
  app,
  page,
}) => {
  const activeRow = app.noteRow("designing-quieter-software.md");
  const firstSelected = app.noteRow("scratch.md");
  const secondSelected = app.noteRow("editor-principles.md");

  await firstSelected.click({ modifiers: ["Control"] });
  await secondSelected.click({ modifiers: ["Control"] });

  // Ctrl+クリックではノートを開かない（Active 行のまま）。
  await expect(app.breadcrumb).toContainText("designing-quieter-software.md");
  await expect(activeRow).toHaveAttribute("aria-current", "true");
  await expect(activeRow).not.toHaveClass(/\bis-selected\b/);
  await expect(firstSelected).toHaveClass(/\bis-selected\b/);
  await expect(secondSelected).toHaveClass(/\bis-selected\b/);
  await expect(app.notesSection.locator(".tree-row.is-selected")).toHaveCount(2);

  // ホバー背景が混ざらないようポインタを外してから、Active 行と選択行の見た目の違いを確認する（AC-B-29 / ADR-024 §5）。
  await app.breadcrumb.hover();
  const [activeStyle, selectedStyle] = await Promise.all([
    activeRow.evaluate((el) => {
      const s = getComputedStyle(el);
      return { backgroundColor: s.backgroundColor, boxShadow: s.boxShadow };
    }),
    firstSelected.evaluate((el) => {
      const s = getComputedStyle(el);
      return { backgroundColor: s.backgroundColor, boxShadow: s.boxShadow };
    }),
  ]);
  expect(activeStyle.boxShadow).toBe("none");
  expect(selectedStyle.boxShadow).not.toBe("none");
  expect(selectedStyle.backgroundColor).not.toBe(activeStyle.backgroundColor);

  // 選択範囲内を右クリックすると件数付きの一括メニューが出る（AC-B-30）。
  await firstSelected.click({ button: "right" });
  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();
  await expect(menu.locator(".context-menu-head")).toHaveText("2 件を選択中");
  await expect(menu.getByRole("menuitem", { name: "アーカイブ", exact: true })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "選択を解除", exact: true })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "開く", exact: true })).toHaveCount(0);
  await expect(menu.getByRole("menuitem", { name: "名前を変更", exact: true })).toHaveCount(0);

  // 選択範囲外を右クリックすると選択が解除され、1 件のメニューに戻る。
  await app.noteRow("design.md").click({ button: "right" });
  await expect(app.notesSection.locator(".tree-row.is-selected")).toHaveCount(0);
  await expect(menu.locator(".context-menu-head")).toHaveCount(0);
  await expect(menu.getByRole("menuitem", { name: "開く", exact: true })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "名前を変更", exact: true })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "アーカイブ", exact: true })).toBeVisible();
});

test("AC-B-31: 複数のノートを一括アーカイブでき、Toast の元に戻すでその一覧だけが戻る", async ({
  app,
  page,
}) => {
  await pauseClock(page);
  await app.noteRow("scratch.md").click({ modifiers: ["Control"] });
  await app.noteRow("editor-principles.md").click({ modifiers: ["Control"] });
  await app.noteRow("scratch.md").click({ button: "right" });
  await page.getByRole("menuitem", { name: "アーカイブ", exact: true }).click();

  await expect(app.noteRow("scratch.md")).toHaveCount(0);
  await expect(app.noteRow("editor-principles.md")).toHaveCount(0);
  await expect(app.notesSection.locator(".tree-row.is-selected")).toHaveCount(0);

  await app.archiveToggle.click();
  await expect(app.archiveRow("scratch.md")).toBeVisible();
  await expect(app.archiveRow("editor-principles.md")).toBeVisible();
  await expect(app.archiveRow("2026-archive-sample.md")).toBeVisible();

  const toast = page.locator(".toast");
  await expect(toast).toBeVisible();
  await expect(toast).toContainText("2 件をアーカイブしました");
  await toast.getByRole("button", { name: "元に戻す" }).click();

  // 一括アーカイブした 2 件だけが戻り、もともと Archive にあった行は残る。
  await expect(app.noteRow("scratch.md")).toBeVisible();
  await expect(app.noteRow("editor-principles.md")).toBeVisible();
  await expect(app.archiveRow("scratch.md")).toHaveCount(0);
  await expect(app.archiveRow("editor-principles.md")).toHaveCount(0);
  await expect(app.archiveRow("2026-archive-sample.md")).toBeVisible();
  await expect(app.noteRow("2026-archive-sample.md")).toHaveCount(0);
});

test("AC-B-32: Escape キーと Workspace の切り替えで選択が解除される", async ({ app, page }) => {
  await app.noteRow("scratch.md").click({ modifiers: ["Control"] });
  await app.noteRow("editor-principles.md").click({ modifiers: ["Control"] });
  await expect(app.notesSection.locator(".tree-row.is-selected")).toHaveCount(2);

  await page.keyboard.press("Escape");
  await expect(app.notesSection.locator(".tree-row.is-selected")).toHaveCount(0);

  // 再度選択した状態で別 Workspace へ切り替えると選択が消える（同じ相対パスがあっても引き継がない）。
  await app.noteRow("scratch.md").click({ modifiers: ["Control"] });
  await app.noteRow("editor-principles.md").click({ modifiers: ["Control"] });
  await expect(app.notesSection.locator(".tree-row.is-selected")).toHaveCount(2);

  await app.tree.getByRole("button", { name: "Workspace を切り替える" }).click();
  await page
    .getByRole("menu", { name: "Workspace" })
    .getByRole("menuitem", { name: /work-notes/ })
    .click();

  await expect(app.noteRow("roadmap.md")).toBeVisible();
  await expect(app.noteRow("scratch.md")).toBeVisible();
  await expect(app.notesSection.locator(".tree-row.is-selected")).toHaveCount(0);

  // 元の Workspace へ戻しても選択は残っていない。
  await app.tree.getByRole("button", { name: "Workspace を切り替える" }).click();
  await page
    .getByRole("menu", { name: "Workspace" })
    .getByRole("menuitem", { name: /^notes\b/ })
    .click();
  await expect(app.noteRow("editor-principles.md")).toBeVisible();
  await expect(app.notesSection.locator(".tree-row.is-selected")).toHaveCount(0);
});

test("ADR-036: 複数選択のピン止め・解除・パスコピーは Toast を出さず静かに伝わる", async ({
  app,
  page,
  context,
}) => {
  await pauseClock(page);
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const readClipboard = () => page.evaluate(() => navigator.clipboard.readText());

  await app.noteRow("scratch.md").click({ modifiers: ["Control"] });
  await app.noteRow("editor-principles.md").click({ modifiers: ["Control"] });
  await app.noteRow("scratch.md").click({ button: "right" });
  await page.getByRole("menuitem", { name: "ピン止め", exact: true }).click();
  await expect(app.noteRow("scratch.md").locator(".tree-pin")).toBeVisible();
  await expect(app.noteRow("editor-principles.md").locator(".tree-pin")).toBeVisible();
  await expect(app.toast).toHaveCount(0);
  await expect(app.srStatus).toContainText("2 件をピン止めしました");

  await app.noteRow("scratch.md").click({ modifiers: ["Control"] });
  await app.noteRow("editor-principles.md").click({ modifiers: ["Control"] });
  await app.noteRow("scratch.md").click({ button: "right" });
  await page.getByRole("menuitem", { name: "パスをコピー", exact: true }).click();
  await expect.poll(readClipboard).toContain("/notes/scratch.md");
  await expect(app.toast).toHaveCount(0);
  await expect(app.statusCue).toContainText("パスをコピーしました");
  await expect(app.srStatus).toContainText("パスをコピーしました");

  await app.noteRow("scratch.md").click({ modifiers: ["Control"] });
  await app.noteRow("editor-principles.md").click({ modifiers: ["Control"] });
  await app.noteRow("scratch.md").click({ button: "right" });
  await page.getByRole("menuitem", { name: "ピン止めを外す", exact: true }).click();
  await expect(app.noteRow("scratch.md").locator(".tree-pin")).toHaveCount(0);
  await expect(app.toast).toHaveCount(0);
  await expect(app.srStatus).toContainText("2 件のピン止めを外しました");
});
