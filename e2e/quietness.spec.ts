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
  installClickListenerProbe,
  scanQuietness,
  type ControlDescriptor,
  type SettingsModalSnapshot,
} from "../src/domain/quietness/allowlist";
import { clearNotices, expect, notices, pauseClock, QuietApp, test as base, watchNotices } from "./fixtures";

/**
 * addEventListener で付けたクリック系のリスナーを数えるため、アプリより先に記録の仕組みを入れる（G-062）。
 * `app` フィクスチャも上書きした `page` を使うので、goto の前に入る。
 */
const test = base.extend({
  page: async ({ page }, use) => {
    await page.addInitScript(installClickListenerProbe);
    await use(page);
  },
});

/**
 * 「ノート」区分でノート一覧にまとめてよいフォルダ（ブラウザ用フォールバックの `/notes` にある実フォルダ。
 * `src/services/native-bridge/browser-fallback.ts` の `/notes/docs/design.md`）。サンプルが変われば照合が落ちて気づく。
 */
const NOTE_FOLDER_NAMES = ["docs"];

/**
 * ブラウザ DOM から、見えている全操作要素を DOM 順に収集する。
 * 単体テストと同じ `scanQuietness`（src/domain/quietness/allowlist.ts）をそのままブラウザへ渡す。
 * 規則を複製しないので、片方だけ直して食い違うことが無い。
 */
async function collectVisibleNormalControls(page: Page): Promise<ControlDescriptor[]> {
  const result = await page
    .locator("body")
    .evaluate(scanQuietness, {
      mode: "normal" as const,
      checkLayout: true,
      selector: INTERACTIVE_SELECTOR,
      noteFolderNames: NOTE_FOLDER_NAMES,
    });
  if (result.mode !== "normal") throw new Error("unreachable");
  return result.controls;
}

/** 設定の照合は背景（`.settings-backdrop`）から集める。dialog の外で背景の中にある部品も数える。 */
async function collectVisibleSettingsModal(dialog: Locator): Promise<SettingsModalSnapshot> {
  const backdrop = dialog.page().locator(".settings-backdrop");
  await expect(backdrop, "設定の背景（.settings-backdrop）が見つかりません").toHaveCount(1);
  const result = await backdrop.evaluate(scanQuietness, {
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

  // PR #115 の独立レビュー指摘 1・4: 捕捉フェーズや addEventListener で付けたリスナー、ハンドラを持つ label、
  // 祖先の visibility: hidden を子で visible に戻したボタン。React の props の経路は単体テストで、ここは実ブラウザの経路を見る。
  await page.locator("footer.statusbar").evaluate((el) => {
    const probe = document.createElement("span");
    probe.id = "quietness-probe-listeners";
    const label = document.createElement("label");
    label.textContent = "履歴 3";
    label.onclick = () => {};
    const capture = document.createElement("span");
    capture.textContent = "履歴 4";
    capture.addEventListener("click", () => {}, { capture: true });
    const listener = document.createElement("span");
    listener.textContent = "履歴 5";
    listener.addEventListener("pointerdown", () => {});
    const hidden = document.createElement("span");
    hidden.hidden = true;
    hidden.style.display = "inline";
    hidden.style.visibility = "hidden";
    hidden.innerHTML = '<button type="button" style="visibility: visible">履歴 6</button>';
    probe.append(label, capture, listener, hidden);
    el.appendChild(probe);
  });
  const listenerDiff = diffControlSequence(await collectVisibleNormalControls(page), expanded);
  expect(listenerDiff.ok).toBe(false);
  expect(listenerDiff.unexpected).toEqual(
    expect.arrayContaining([
      "statusbar:label:履歴 3",
      "statusbar:clickable:履歴 4",
      "statusbar:clickable:履歴 5",
      "statusbar:button:履歴 6",
    ]),
  );
  await page.locator("#quietness-probe-listeners").evaluate((el) => el.remove());

  // PR #115 の独立レビュー指摘 2・3: Live のウィジェットの中に足したボタンと、aria-expanded まで借りたフォルダ行。
  // CodeMirror は .cm-content の直下に足した DOM を戻すので、サンプル文書の表（Live のウィジェット）の中に足す。
  await page.locator(".cm-content .live-widget").first().evaluate((el) => {
    const button = document.createElement("button");
    button.id = "quietness-probe-widget";
    button.type = "button";
    button.textContent = "コピー";
    el.appendChild(button);
  });
  const notesSection = page
    .locator("nav.tree > section.tree-section")
    .filter({ has: page.locator(":scope > .section-head > h2.section-label", { hasText: /^ノート$/ }) });
  await notesSection.locator(".tree-row--file").first().evaluate((el) => {
    const row = document.createElement("button");
    row.id = "quietness-probe-folder";
    row.type = "button";
    row.className = "tree-row tree-row--folder";
    row.setAttribute("aria-expanded", "false");
    row.innerHTML = '<span class="tree-label">履歴</span>';
    el.insertAdjacentElement("afterend", row);
  });
  const borrowedDiff = diffControlSequence(await collectVisibleNormalControls(page), expanded);
  expect(borrowedDiff.ok).toBe(false);
  expect(borrowedDiff.unexpected).toEqual(expect.arrayContaining(["workspace:button:コピー", "sidebar:button:履歴"]));
  await page.locator("#quietness-probe-widget").evaluate((el) => el.remove());
  await page.locator("#quietness-probe-folder").evaluate((el) => el.remove());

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

  // PR #115 の独立レビュー指摘 1: 設定の背景の中で、dialog の外に置いたボタン。
  await dialog.evaluate((el) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "settings-reset";
    button.style.position = "fixed";
    button.style.left = "8px";
    button.style.bottom = "8px";
    button.textContent = "初期設定に戻す";
    el.insertAdjacentElement("afterend", button);
  });
  const backdropSnap = await collectVisibleSettingsModal(dialog);
  expect(backdropSnap.strayControls).toEqual(
    expect.arrayContaining([{ kind: "button", label: "初期設定に戻す（dialog の外）" }]),
  );
});

const SCRATCH = "/notes/scratch.md";
const QUIET_BODY = "静かな本文";

interface FallbackHooks {
  seedHistory: (path: string, version: { at: number; trigger: string; content: string }) => void;
  setHistoryFailure: (failure: { incomplete?: boolean }) => void;
  externalChange: (path: string, content: string) => void;
}

type QuietWindow = Window & { __quietFallback: FallbackHooks };

/** 文書を離れて戻り、2 回保存する。終わりの画面はいつも同じ（本文は QUIET_BODY、カーソルは末尾、clean）。 */
async function leaveAndSave(app: QuietApp): Promise<void> {
  await app.openNote("editor-principles.md");
  await app.openNote("scratch.md");
  for (const text of ["途中の本文", QUIET_BODY]) {
    await app.replaceBody(text);
    await expect(app.dirtyDot).not.toHaveCount(0);
    await expect(app.dirtyDot).toHaveCount(0);
  }
}

/** 画面をそのまま撮る（出入りの動きは終わった形で写る）。点滅するカーソルだけを隠すので、CSS の点や押せない文字の追加も違いになる。 */
async function shoot(page: Page): Promise<Buffer> {
  return page.screenshot({ animations: "disabled", style: ".cm-cursorLayer { visibility: hidden !important; }" });
}

/**
 * 2 枚の画面で違う範囲。同じなら null。描き直しのたびに角丸やアイコンの曲線の縁が揺れる（実測で最大 22 / 255、
 * 縦横 3 画素まで）ので、1 画素でも大きく違うところと、小さくても 4×4 画素の面で揃って違うところ（淡い塗り）を数える。
 */
async function screenDiff(page: Page, before: Buffer, after: Buffer): Promise<string | null> {
  return page.evaluate(
    async (shots) => {
      const [a, b] = await Promise.all(
        shots.map(async (base64) => {
          const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
          const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
          const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext("2d")!;
          context.drawImage(bitmap, 0, 0);
          return context.getImageData(0, 0, bitmap.width, bitmap.height);
        }),
      );
      if (a!.width !== b!.width || a!.height !== b!.height) return "画面の大きさ";
      const xs: number[] = [];
      const ys: number[] = [];
      const { width, height } = a!;
      const gap = new Uint8Array(width * height);
      a!.data.forEach((value, i) => {
        const pixel = Math.floor(i / 4);
        gap[pixel] = Math.max(gap[pixel]!, Math.abs(value - b!.data[i]!));
      });
      const offsets = Array.from({ length: 16 }, (_, k) => (k % 4) + Math.floor(k / 4) * width);
      gap.forEach((value, pixel) => {
        const x = pixel % width;
        const y = Math.floor(pixel / width);
        const filled = value > 4 && x + 4 <= width && y + 4 <= height && offsets.every((o) => gap[pixel + o]! > 4);
        if (value <= 40 && !filled) return;
        xs.push(x);
        ys.push(y);
      });
      const min = (values: number[]) => values.reduce((m, v) => Math.min(m, v));
      const max = (values: number[]) => values.reduce((m, v) => Math.max(m, v));
      return xs.length === 0 ? null : `x ${min(xs)}〜${max(xs)}, y ${min(ys)}〜${max(ys)}`;
    },
    [before.toString("base64"), after.toString("base64")],
  );
}

/** 比べる元の画面。表題の高さはフォントを読み終えてから開いたときに決まるので、1 周してから撮る。 */
async function shootBaseline(app: QuietApp): Promise<Buffer> {
  await leaveAndSave(app);
  await app.page.evaluate(() => document.fonts.ready.then(() => undefined));
  await leaveAndSave(app);
  return shoot(app.page);
}

async function expectSameScreen(page: Page, baseline: Buffer, state: string): Promise<void> {
  await base.info().attach(`${state}（比べる元）`, { body: baseline, contentType: "image/png" });
  await expect
    .poll(async () => screenDiff(page, baseline, await shoot(page)), {
      message: `${state}の画面が、履歴の無いときと違います（AC-R-3）`,
    })
    .toBeNull();
}

test("AC-R-3: 版があるとき・版を残せないとき・競合を解いて外部の版を残したあとも、ふだんの画面は履歴の無いときと同じで、通知も出ない", async ({
  app,
  page,
}) => {
  await watchNotices(page);
  const baseline = await shootBaseline(app);

  await page.evaluate((path) => {
    const { __quietFallback } = window as unknown as QuietWindow;
    for (const [i, trigger] of ["open", "save", "external", "restore", "leave"].entries()) {
      __quietFallback.seedHistory(path, { at: Date.UTC(2026, 10, 30 - i), trigger, content: `昔の本文 ${i}` });
    }
  }, SCRATCH);
  await leaveAndSave(app);
  await expectSameScreen(page, baseline, "版があるとき");

  await page.evaluate(() => (window as unknown as QuietWindow).__quietFallback.setHistoryFailure({ incomplete: true }));
  await leaveAndSave(app);
  await expectSameScreen(page, baseline, "版を残せないとき");
  expect(await notices(page)).toEqual([]);

  // 競合の banner は問題のある間だけ出る。解いたあとに履歴の跡が残らないこと。
  await pauseClock(page);
  await app.replaceBody("自分の本文");
  await page.evaluate((path) => (window as unknown as QuietWindow).__quietFallback.externalChange(path, "外の本文"), SCRATCH);
  await page.getByRole("alert").getByRole("button", { name: "自分の変更を残す" }).click();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(app.dirtyDot).toHaveCount(0);
  // 「残した」の静かな返事（約 2 秒）が消えたところから、また通知を数える。
  await page.clock.runFor(3000);
  await expect(app.srStatus).toHaveText("");
  await page.clock.resume();
  await clearNotices(page);
  await leaveAndSave(app);
  await expectSameScreen(page, baseline, "外部の版を残したあと");
  expect(await notices(page)).toEqual([]);
});

test("AC-R-3: 履歴の印（CSS だけの点・押せない文字）と一瞬の Toast が足されたら検出する", async ({ app, page }) => {
  await watchNotices(page);
  const baseline = await shootBaseline(app);
  await expectSameScreen(page, baseline, "何も足していない");

  const style = await page.addStyleTag({
    content:
      '.tree-row--file::after { content: ""; width: 4px; height: 4px; border-radius: 50%; background: currentColor; }',
  });
  expect(await screenDiff(page, baseline, await shoot(page))).not.toBeNull();
  await style.evaluate((el) => (el as Element).remove());
  await expectSameScreen(page, baseline, "点を外したあと");

  const tint = await page.addStyleTag({ content: ".tree-row--file { background: rgb(0 0 0 / 4%) !important; }" });
  expect(await screenDiff(page, baseline, await shoot(page))).not.toBeNull();
  await tint.evaluate((el) => (el as Element).remove());
  await expectSameScreen(page, baseline, "淡い塗りを外したあと");

  await page.locator("footer.statusbar").evaluate((el) => {
    const badge = document.createElement("span");
    badge.id = "quietness-probe-badge";
    badge.textContent = "履歴 3";
    el.appendChild(badge);
  });
  expect(await screenDiff(page, baseline, await shoot(page))).not.toBeNull();
  await page.locator("#quietness-probe-badge").evaluate((el) => el.remove());

  expect(await notices(page)).toEqual([]);
  await page.evaluate(async () => {
    const toast = document.createElement("div");
    toast.className = "toast";
    toast.textContent = "版を残しました";
    document.body.appendChild(toast);
    await Promise.resolve();
    toast.remove();
  });
  expect(await notices(page)).toContain("版を残しました");
});

/** 文字・aria-label・title・placeholder のどこかに v0.3.0 の入口の名前がある、見えている要素の文。 */
async function entryTexts(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll("body *")]
      .filter((el) => el.checkVisibility())
      .flatMap((el) => [
        ...[...el.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent ?? ""),
        ...["aria-label", "title", "placeholder"].map((name) => el.getAttribute(name) ?? ""),
      ])
      .filter((text) => /変更履歴|差分を見る|この版/.test(text)),
  );
}

test("AC-R-4: 変更履歴と差分の入口は、Command Palette・Sidebar の行の Context Menu・競合の banner の中だけにある", async ({
  app,
  page,
}) => {
  await app.openNote("scratch.md");
  await expect.poll(() => entryTexts(page), "ふだんの画面").toEqual([]);

  // 入口を置かない場所: 「その他」・Workspace の切り替え・本文と複数選択の Context Menu・設定の全区分。
  await page.getByRole("button", { name: "その他" }).click();
  await expect(page.getByRole("menuitem", { name: "Metadata を追加" })).toBeVisible();
  expect(await entryTexts(page), "「その他」").toEqual([]);
  // 「その他」はポインターが外へ出ると閉じる。
  await page.getByRole("menu").hover();
  await app.editor.hover();
  await expect(page.getByRole("menu")).toHaveCount(0);

  await app.tree.getByRole("button", { name: "Workspace を切り替える" }).click();
  await expect(page.getByRole("menu", { name: "Workspace" })).toBeVisible();
  expect(await entryTexts(page), "Workspace の切り替え").toEqual([]);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);

  await app.editor.click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "元に戻す" })).toBeVisible();
  expect(await entryTexts(page), "本文の Context Menu").toEqual([]);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);

  await page.locator(".sidebar-bottom").getByRole("button", { name: "設定" }).click();
  const dialog = page.getByRole("dialog", { name: "設定" });
  for (const section of ALLOWED_SETTINGS_SECTIONS) {
    await dialog.getByRole("button", { name: section.navLabel, exact: true }).click();
    await expect(dialog.getByRole("heading", { level: 3, name: section.navLabel })).toBeVisible();
    expect(await entryTexts(page), `設定の${section.navLabel}`).toEqual([]);
  }
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  // 競合の無いとき: 変更履歴だけが、行の Context Menu と Command Palette にある。
  await app.noteRow("scratch.md").click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "変更履歴…" })).toBeVisible();
  expect(await entryTexts(page), "行の Context Menu").toEqual(["変更履歴…"]);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);

  await page.keyboard.press("ControlOrMeta+k");
  await page.keyboard.type(">");
  await expect(app.palette.getByRole("option", { name: "変更履歴…" })).toBeVisible();
  expect(await entryTexts(page), "Command Palette").toEqual(["変更履歴…"]);
  await page.keyboard.press("Escape");
  await expect(app.palette).toHaveCount(0);

  // 競合の間だけ、「差分を見る」が banner と Command Palette に出る。
  await app.replaceBody("自分の本文");
  await page.evaluate((path) => (window as unknown as QuietWindow).__quietFallback.externalChange(path, "外の本文"), SCRATCH);
  await expect(page.getByRole("alert").getByRole("button", { name: "差分を見る" })).toBeVisible();
  expect(await entryTexts(page), "競合の画面").toEqual(["差分を見る"]);
  await page.keyboard.press("ControlOrMeta+k");
  await page.keyboard.type(">");
  await expect(app.palette.getByRole("option", { name: "差分を見る" })).toBeVisible();
  await expect(app.palette.getByRole("option", { name: "変更履歴…" })).toBeVisible();

  await page.keyboard.press("Escape");
  await app.noteRow("scratch.md").click({ modifiers: ["Control"] });
  await app.noteRow("editor-principles.md").click({ modifiers: ["Control"] });
  await app.noteRow("scratch.md").click({ button: "right" });
  await expect(page.getByRole("menu")).toBeVisible();
  expect(await entryTexts(page), "複数選択の Context Menu").toEqual(["差分を見る"]);
});
