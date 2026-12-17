/**
 * 静かさのガード（G-062 / AC-R-1 / AC-R-2 / IDEA-005）のブラウザ E2E。
 *
 * 実ブラウザ（Chromium）で計算済みスタイルと配置を含めて、
 * - AC-R-1: ふだんの画面（Write・clean・問題なし・Popover / Palette / Find bar 閉）に
 *   常に見えている操作要素（ボタン・入力・リンク）とその並びが許可一覧と一致すること
 * - AC-R-2: 設定画面の全セクション・設定項目・操作部品が許可一覧と一致すること
 * を確かめる。
 */
import type { Locator, Page } from "@playwright/test";
import {
  ALLOWED_SETTINGS_HEADER_CONTROLS,
  ALLOWED_SETTINGS_SECTIONS,
  INTERACTIVE_SELECTOR,
  diffControlSequence,
  diffSettingsSection,
  diffStringSequence,
  expectedNormalControls,
  expectedSettingsSection,
  scanQuietness,
  type ControlDescriptor,
  type SettingsModalSnapshot,
} from "../src/domain/quietness/allowlist";
import { expect, QuietApp, test } from "./fixtures";

/**
 * ブラウザ DOM から、見えている全操作要素を DOM 順に収集する。
 * 単体テストと同じ `scanQuietness`（src/domain/quietness/allowlist.ts）をそのままブラウザへ渡す。
 * 規則を複製しないので、片方だけ直して食い違うことが無い。
 */
async function collectVisibleNormalControls(page: Page): Promise<ControlDescriptor[]> {
  const result = await page
    .locator("body")
    .evaluate(scanQuietness, { mode: "normal" as const, checkLayout: true, selector: INTERACTIVE_SELECTOR });
  if (result.mode !== "normal") throw new Error("unreachable");
  return result.controls;
}

async function collectVisibleSettingsModal(dialog: Locator): Promise<SettingsModalSnapshot> {
  const result = await dialog.evaluate(scanQuietness, {
    mode: "settings" as const,
    checkLayout: true,
    selector: INTERACTIVE_SELECTOR,
  });
  if (result.mode !== "settings") throw new Error("unreachable");
  return result.snapshot;
}

/** 出入りのアニメーション（サイドバーの開閉・編集方式の切替・設定パネル）が終わってから可視要素を測る。 */
async function settleAnimations(page: Page): Promise<void> {
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== "running"));
}

test("AC-R-1: ふだんの画面（折りたたみ・展開・Front Matter なし・Source）で常に見えている操作要素とその並びが許可一覧と一致する", async ({
  page,
}) => {
  // 初期表示（折りたたみ Rail）を確かめるため、expandSidebar を呼ばずに直接開く。
  await page.goto("/");
  const app = new QuietApp(page);
  await expect(app.editor).toBeVisible();
  await expect(app.breadcrumb).toContainText("designing-quieter-software.md");
  await expect(app.metadataSummary).toBeVisible();
  await expect(app.dirtyDot).toHaveCount(0);

  // ふだんの画面に一時 UI（バナー・トースト・ダイアログ・メニュー・検索・比べる画面）が出ていないこと。
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(app.toast).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(page.getByRole("search")).toHaveCount(0);
  await expect(page.locator(".compare")).toHaveCount(0);

  // 1) 初期表示（Sidebar 折りたたみ Rail・Live・Front Matter あり）
  await settleAnimations(page);
  const collapsedControls = await collectVisibleNormalControls(page);
  const collapsedDiff = diffControlSequence(
    collapsedControls,
    expectedNormalControls({
      sidebar: "collapsed",
      editMode: "live",
      hasFrontmatter: true,
    }),
  );
  expect(collapsedDiff.ok, collapsedDiff.summary).toBe(true);

  // 2) Sidebar 展開（Archive・Recent あり、いずれも既定で閉じた見出しだけ）
  await app.expandSidebar();
  await settleAnimations(page);
  const expandedControls = await collectVisibleNormalControls(page);
  const expandedDiff = diffControlSequence(
    expandedControls,
    expectedNormalControls({
      sidebar: "expanded",
      editMode: "live",
      hasFrontmatter: true,
      hasArchived: true,
      hasRecents: true,
    }),
  );
  expect(expandedDiff.ok, expandedDiff.summary).toBe(true);

  // 3) Front Matter のない文書（scratch.md）
  await app.openNote("scratch.md");
  await expect(app.metadataSummary).toHaveCount(0);
  await settleAnimations(page);
  const noFmControls = await collectVisibleNormalControls(page);
  const noFmDiff = diffControlSequence(
    noFmControls,
    expectedNormalControls({
      sidebar: "expanded",
      editMode: "live",
      hasFrontmatter: false,
      hasArchived: true,
      hasRecents: true,
    }),
  );
  expect(noFmDiff.ok, noFmDiff.summary).toBe(true);

  // 4) Source 編集方式
  await app.useSourceEditing();
  await settleAnimations(page);
  const sourceControls = await collectVisibleNormalControls(page);
  const sourceDiff = diffControlSequence(
    sourceControls,
    expectedNormalControls({
      sidebar: "expanded",
      editMode: "source",
      hasFrontmatter: false,
      hasArchived: true,
      hasRecents: true,
    }),
  );
  expect(sourceDiff.ok, sourceDiff.summary).toBe(true);
});

test("AC-R-2: 設定画面のセクションと全設定項目・操作部品が許可一覧と一致する", async ({
  app: _app,
  page,
}) => {
  await page.locator(".sidebar-bottom").getByRole("button", { name: "設定" }).click();
  const dialog = page.getByRole("dialog", { name: "設定" });
  await expect(dialog).toBeVisible();
  // 設定パネルの出入りアニメーション（opacity 0 -> 1）が終わってから可視要素を測る。
  await settleAnimations(page);

  const expectedHeader = ALLOWED_SETTINGS_HEADER_CONTROLS.map((c) => `${c.kind}:${c.label}`);
  const expectedNav = ALLOWED_SETTINGS_SECTIONS.map((s) => s.navLabel);

  for (const section of ALLOWED_SETTINGS_SECTIONS) {
    await dialog.getByRole("navigation", { name: "設定セクション" }).getByRole("button", { name: section.navLabel, exact: true }).click();
    await expect(dialog.getByRole("heading", { level: 3, name: section.navLabel })).toBeVisible();

    const snap = await collectVisibleSettingsModal(dialog);

    const headerDiff = diffStringSequence(
      snap.headerControls.map((c) => `${c.kind}:${c.label}`),
      expectedHeader,
      "設定ヘッダーの操作部品が許可一覧と一致しません（AC-R-2）",
    );
    expect(headerDiff.ok, headerDiff.summary).toBe(true);

    const navDiff = diffStringSequence(
      snap.navTabs,
      expectedNav,
      "設定セクションの一覧が許可一覧と一致しません（AC-R-2）",
    );
    expect(navDiff.ok, navDiff.summary).toBe(true);

    const secDiff = diffSettingsSection(
      section.id,
      snap.section,
      expectedSettingsSection(section.id, { contextMenuSupported: false }),
    );
    expect(secDiff.ok, secDiff.summary).toBe(true);

    // 3 区画（タイトルバー・ナビ・コンテンツ）の外に操作部品は置かない。
    expect(snap.strayControls, "設定画面の 3 区画の外に操作部品があります（AC-R-2）").toEqual([]);
  }
});

// PR #111 の独立レビューで、実ブラウザでも照合をすり抜けた書き方（陽性対照）。計算済みスタイルの経路でも落ちることを確かめる。
test("AC-R-1 AC-R-2: aria-hidden の中のボタン・クリックのハンドラだけの要素・設定画面の 3 区画の外のボタンを検出して失敗する", async ({
  app,
  page,
}) => {
  await expect(app.editor).toBeVisible();
  await settleAnimations(page);
  const expanded = expectedNormalControls({
    sidebar: "expanded",
    editMode: "live",
    hasFrontmatter: true,
    hasArchived: true,
    hasRecents: true,
  });
  const baseline = diffControlSequence(await collectVisibleNormalControls(page), expanded);
  expect(baseline.ok, baseline.summary).toBe(true);

  // 指摘 2: aria-hidden の祖先があっても、見えて押せるボタンは数える。
  await page.locator(".top-actions").evaluate((el) => {
    const wrapper = document.createElement("span");
    wrapper.id = "quietness-probe-hidden";
    wrapper.setAttribute("aria-hidden", "true");
    wrapper.innerHTML = '<button type="button" class="icon-btn">履歴</button>';
    el.appendChild(wrapper);
  });
  const hiddenDiff = diffControlSequence(await collectVisibleNormalControls(page), expanded);
  expect(hiddenDiff.ok).toBe(false);
  expect(hiddenDiff.unexpected).toContain("topbar:button:履歴（aria-hidden の中）");
  await page.locator("#quietness-probe-hidden").evaluate((el) => el.remove());

  // 指摘 3: role も tabindex も無く、クリックのハンドラだけを持つ要素。
  await page.locator("footer.statusbar").evaluate((el) => {
    const span = document.createElement("span");
    span.id = "quietness-probe-click";
    span.textContent = "履歴 3";
    span.onclick = () => {};
    el.appendChild(span);
  });
  const clickDiff = diffControlSequence(await collectVisibleNormalControls(page), expanded);
  expect(clickDiff.ok).toBe(false);
  expect(clickDiff.unexpected).toContain("statusbar:clickable:履歴 3");
  await page.locator("#quietness-probe-click").evaluate((el) => el.remove());

  // 指摘 1: 設定画面の 3 区画の外（コンテンツの手前）に置いたボタン。
  await page.locator(".sidebar-bottom").getByRole("button", { name: "設定" }).click();
  const dialog = page.getByRole("dialog", { name: "設定" });
  await expect(dialog).toBeVisible();
  await settleAnimations(page);
  await dialog.locator(".settings-content").evaluate((el) => {
    const button = document.createElement("button");
    button.type = "button";
    button.style.position = "absolute";
    button.style.right = "8px";
    button.style.bottom = "8px";
    button.textContent = "履歴をすべて消す";
    el.insertAdjacentElement("beforebegin", button);
  });
  const snap = await collectVisibleSettingsModal(dialog);
  expect(snap.strayControls).toEqual([{ kind: "button", label: "履歴をすべて消す" }]);
});
