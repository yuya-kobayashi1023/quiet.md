/** Settings Modal（AC-I-1〜AC-I-10 / AC-M-3）の E2E。 */
import { expect, test } from "./fixtures";

test("AC-I-1 AC-I-2 AC-I-3: Sidebar 最下部（Slider controls アイコン）から設定を開き、一般 / エディタ / 外観を切り替えられる", async ({
  app,
  page,
}) => {
  const sidebar = page.locator("aside.sidebar");
  const bottom = sidebar.locator(".sidebar-bottom");
  const settingsBtn = bottom.getByRole("button", { name: "設定" });
  await expect(settingsBtn).toBeVisible();

  // AC-I-1: Sidebar 最下部に配置されている（ファイル一覧の領域より下）。
  const treeBox = await app.tree.boundingBox();
  const btnBox = await settingsBtn.boundingBox();
  expect(treeBox).not.toBeNull();
  expect(btnBox).not.toBeNull();
  expect(btnBox!.y).toBeGreaterThanOrEqual(treeBox!.y + treeBox!.height - 1);

  // AC-I-2: Gear ではなく Slider controls アイコン（横線 + 3つのつまみ円）。
  const icon = settingsBtn.locator("svg");
  await expect(icon.locator("path")).toHaveCount(1);
  await expect(icon.locator("circle")).toHaveCount(3);

  await settingsBtn.click();
  const dialog = page.getByRole("dialog", { name: "設定" });
  await expect(dialog).toBeVisible();

  // AC-I-3: 一般 / エディタ / 外観の3タブを切り替えられる。
  const nav = dialog.getByRole("navigation", { name: "設定セクション" });
  await expect(nav.getByRole("button")).toHaveText(["一般", "エディタ", "外観"]);
  await expect(dialog.getByRole("heading", { level: 3, name: "一般" })).toBeVisible();

  await nav.getByRole("button", { name: "エディタ" }).click();
  await expect(dialog.getByRole("heading", { level: 3, name: "エディタ" })).toBeVisible();

  await nav.getByRole("button", { name: "外観" }).click();
  await expect(dialog.getByRole("heading", { level: 3, name: "外観" })).toBeVisible();
});

test("AC-I-4 AC-I-6 AC-I-7 AC-I-8: 完了・Esc・Backdrop クリックで閉じ、開いた設定ボタンへ focus が戻る", async ({
  app: _app,
  page,
}) => {
  const settingsBtn = page.locator(".sidebar-bottom").getByRole("button", { name: "設定" });
  const dialog = page.getByRole("dialog", { name: "設定" });

  // AC-I-4 + AC-I-8: 開くとモーダル内に focus が入り、「完了」で閉じて元のボタンへ戻る。
  await settingsBtn.click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: "完了" })).toBeFocused();
  await dialog.getByRole("button", { name: "完了" }).click();
  await expect(dialog).toBeHidden();
  await expect(settingsBtn).toBeFocused();

  // AC-I-6 + AC-I-8: Esc で閉じて元のボタンへ戻る。
  await settingsBtn.click();
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(settingsBtn).toBeFocused();

  // AC-I-7 + AC-I-8: パネル内のクリックでは閉じず、Backdrop クリックで閉じて元のボタンへ戻る。
  await settingsBtn.click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole("heading", { level: 2, name: "設定" }).click();
  await expect(dialog).toBeVisible();

  await page.locator(".settings-backdrop").click({ position: { x: 8, y: 8 } });
  await expect(dialog).toBeHidden();
  await expect(settingsBtn).toBeFocused();
});

test("AC-M-3 AC-I-8: Tab / Shift+Tab で Settings Modal の外へ focus が出ない", async ({
  app: _app,
  page,
}) => {
  const settingsBtn = page.locator(".sidebar-bottom").getByRole("button", { name: "設定" });
  await settingsBtn.click();
  const dialog = page.getByRole("dialog", { name: "設定" });
  await expect(dialog).toBeVisible();

  const doneBtn = dialog.getByRole("button", { name: "完了" });
  await expect(doneBtn).toBeFocused();

  // 先頭から Shift+Tab で末尾へ折り返す。
  await page.keyboard.press("Shift+Tab");
  const lastGeneral = dialog.getByRole("switch", { name: "起動時に前回のノートを開く" });
  await expect(lastGeneral).toBeFocused();

  // 末尾から Tab で先頭へ戻る。
  await page.keyboard.press("Tab");
  await expect(doneBtn).toBeFocused();

  // エディタタブで末尾のスイッチが disabled になっても focus が外へ漏れない。
  await dialog.getByRole("navigation", { name: "設定セクション" }).getByRole("button", { name: "エディタ" }).click();
  const halfWidthAscii = dialog.getByRole("switch", { name: "全角の英数字と記号を半角にする" });
  const halfWidthSep = dialog.getByRole("switch", { name: "区切り記号も半角にする" });
  await halfWidthAscii.click();
  await expect(halfWidthSep).toBeDisabled();

  // 有効な最後の要素（halfWidthAscii）から Tab で先頭（完了）へ折り返す。
  await halfWidthAscii.focus();
  await page.keyboard.press("Tab");
  await expect(doneBtn).toBeFocused();

  // 先頭から Shift+Tab で有効な最後の要素（halfWidthAscii）へ折り返す。
  await page.keyboard.press("Shift+Tab");
  await expect(halfWidthAscii).toBeFocused();
});

test("AC-I-5: 外観のカラーテーマを矢印キーで切り替えても、フォーカスが選択した見本に残る", async ({
  app: _app,
  page,
}) => {
  await page.locator(".sidebar-bottom").getByRole("button", { name: "設定" }).click();
  const dialog = page.getByRole("dialog", { name: "設定" });
  await dialog.getByRole("navigation", { name: "設定セクション" }).getByRole("button", { name: "外観" }).click();

  const mist = dialog.getByRole("radio", { name: "Mist" });
  const ocean = dialog.getByRole("radio", { name: "Ocean" });
  const iris = dialog.getByRole("radio", { name: "Iris" });

  await mist.focus();
  await expect(mist).toBeFocused();

  await page.keyboard.press("ArrowRight");
  await expect(ocean).toBeChecked();
  await expect(ocean).toBeFocused();
  await expect(page.locator("html")).toHaveAttribute("data-palette", "ocean");

  await page.keyboard.press("ArrowRight");
  await expect(iris).toBeChecked();
  await expect(iris).toBeFocused();
  await expect(page.locator("html")).toHaveAttribute("data-palette", "iris");
});

test("AC-I-9 AC-I-10: 設定変更時の一時 Saved feedback は文書の Dirty dot や Status bar と混同しない", async ({
  page,
}) => {
  await page.clock.install({ time: new Date("2026-12-01T09:00:00") });
  await page.goto("/");
  const editor = page.getByRole("textbox", { name: "Markdown エディタ" });
  await expect(editor).toBeVisible();
  await page.getByRole("button", { name: "サイドバーを開く" }).click();

  const settingsBtn = page.locator(".sidebar-bottom").getByRole("button", { name: "設定" });
  const dialog = page.getByRole("dialog", { name: "設定" });
  const dirtyDot = page.getByRole("img", { name: "未保存の変更があります" });
  const statusBar = page.getByRole("contentinfo");

  // Clean な状態で設定を変更しても文書は Dirty にならず、自動保存をオフにしておく。
  await expect(dirtyDot).toHaveCount(0);
  await settingsBtn.click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole("switch", { name: "自動保存" }).click();
  await expect(dirtyDot).toHaveCount(0);
  await dialog.getByRole("button", { name: "完了" }).click();
  await expect(dialog).toBeHidden();

  // 本文を編集して Dirty 状態を作る（自動保存はオフなので Dirty のまま）。
  await editor.click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(" edit");
  await expect(dirtyDot).toBeVisible();

  // 時計を止めて Settings の一時 Saved feedback を決定論的に確かめる。
  await page.clock.pauseAt(new Date("2026-12-01T10:00:00"));
  await settingsBtn.click();
  const savedFeedback = dialog.locator(".settings-saved");
  await expect(savedFeedback).toHaveText("");

  await dialog.getByRole("switch", { name: "起動時に前回のノートを開く" }).click();

  // AC-I-9: 設定内に一時的な Saved feedback が出る。
  await expect(savedFeedback).toHaveText("設定を保存しました");
  await expect(savedFeedback).toHaveClass(/is-visible/);

  // AC-I-10: 文書の Dirty dot は消えず、Status bar にも Saved 表示が出ない。
  await expect(dirtyDot).toBeVisible();
  await expect(statusBar).not.toContainText(/Saved|保存/);

  // AC-I-9: 一定時間（1100ms）後に設定の Saved feedback は自動で消える。
  await page.clock.runFor(1200);
  await expect(savedFeedback).toHaveText("");
  await expect(savedFeedback).not.toHaveClass(/is-visible/);

  // 文書は依然として Dirty のまま（設定保存と文書保存が独立している）。
  await expect(dirtyDot).toBeVisible();
});
