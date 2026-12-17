/**
 * 静かさのガード（G-029 / AC-R-1 / AC-R-2 / IDEA-005）のブラウザ E2E。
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
  type AllowedSettingsControl,
  type ControlDescriptor,
  type ControlKind,
  type ScreenRegion,
  type SettingsSectionSnapshot,
} from "../src/domain/quietness/allowlist";
import { expect, QuietApp, test } from "./fixtures";

/**
 * ブラウザ DOM から、視覚的に表示されている全操作要素を DOM 順に収集する。
 * `src/domain/quietness/allowlist.ts` の分類規則と同じ基準を使う。
 */
async function collectVisibleNormalControls(page: Page): Promise<ControlDescriptor[]> {
  return page.evaluate((selector: string): ControlDescriptor[] => {
    const isVisible = (el: Element): boolean => {
      if (el.closest("[hidden], [inert], [aria-hidden='true']")) return false;
      let cur: Element | null = el;
      while (cur && cur !== document.documentElement) {
        const style = getComputedStyle(cur);
        if (style.display === "none" || style.visibility === "hidden") return false;
        const opacity = parseFloat(style.opacity);
        if (opacity === 0 && (cur !== el || style.pointerEvents === "none")) return false;
        cur = cur.parentElement;
      }
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const kindOf = (el: Element): ControlKind => {
      const role = el.getAttribute("role");
      switch (role) {
        case "button":
        case "tab":
        case "switch":
        case "textbox":
        case "combobox":
        case "menuitem":
        case "link":
        case "checkbox":
        case "radio":
        case "slider":
          return role;
      }
      const tag = el.tagName.toLowerCase();
      if (tag === "button" || tag === "summary") return "button";
      if (tag === "a") return "link";
      if (tag === "textarea") return "textbox";
      if (tag === "select") return "combobox";
      if (tag === "input") {
        const type = (el.getAttribute("type") ?? "text").toLowerCase();
        if (type === "radio") return "radio";
        if (type === "checkbox") return "checkbox";
        return "input";
      }
      const ce = el.getAttribute("contenteditable");
      if (ce === "" || ce === "true") return "textbox";
      return "focusable";
    };

    const labelOf = (el: Element): string => {
      if (el.tagName.toLowerCase() === "input" && el.getAttribute("type") === "radio") {
        const name = el.getAttribute("name") ?? "";
        const value = el.getAttribute("value") ?? "";
        if (name && value) return `${name}=${value}`;
      }
      const aria = el.getAttribute("aria-label")?.trim();
      if (aria) return aria;
      const text = el.textContent?.replace(/\s+/g, " ").trim();
      if (text) return text;
      const title = el.getAttribute("title")?.trim();
      if (title) return title;
      return el.tagName.toLowerCase();
    };

    const regionOf = (el: Element): ScreenRegion => {
      if (el.closest("aside.sidebar")) return "sidebar";
      if (el.closest("header.topbar")) return "topbar";
      if (el.closest("main.workspace")) return "workspace";
      if (el.closest("footer.statusbar")) return "statusbar";
      return "outside";
    };

    const out: ControlDescriptor[] = [];
    for (const el of document.querySelectorAll(selector)) {
      if (!isVisible(el)) continue;
      if (el.closest(".cm-content") && !el.matches(".cm-content")) continue;

      const region = regionOf(el);

      const inNotesSection =
        region === "sidebar" &&
        el.tagName.toLowerCase() === "button" &&
        el.matches(".tree-row--file, .tree-row--folder") &&
        !el.hasAttribute("aria-haspopup") &&
        el.closest("nav.tree > section.tree-section:nth-of-type(2)") !== null;
      if (inNotesSection) {
        const prev = out[out.length - 1];
        if (!(prev && prev.region === "sidebar" && prev.kind === "data-rows" && prev.label === "ノート一覧")) {
          out.push({ region: "sidebar", kind: "data-rows", label: "ノート一覧" });
        }
        continue;
      }

      const isWorkspaceCurrentRow =
        region === "sidebar" &&
        el.tagName.toLowerCase() === "button" &&
        el.matches(".tree-row--file[aria-haspopup='menu']") &&
        el.closest("nav.tree > section.tree-section:first-of-type") !== null;
      if (isWorkspaceCurrentRow) {
        out.push({ region: "sidebar", kind: "button", label: "現在のワークスペース" });
        continue;
      }

      const isCountToggle =
        region === "statusbar" &&
        el.matches("button.status-button") &&
        el.getAttribute("title") === "文字数と語数を切り替える";
      if (isCountToggle) {
        out.push({ region: "statusbar", kind: "button", label: "文字数・語数切替" });
        continue;
      }

      out.push({ region, kind: kindOf(el), label: labelOf(el) });
    }
    return out;
  }, INTERACTIVE_SELECTOR);
}

async function collectVisibleSettingsModal(dialog: Locator): Promise<{
  headerControls: AllowedSettingsControl[];
  navTabs: string[];
  section: SettingsSectionSnapshot;
}> {
  return dialog.evaluate((root, selector: string) => {
    const isVisible = (el: Element): boolean => {
      if (el.closest("[hidden], [inert], [aria-hidden='true']")) return false;
      let cur: Element | null = el;
      while (cur && cur !== document.documentElement) {
        const style = getComputedStyle(cur);
        if (style.display === "none" || style.visibility === "hidden") return false;
        const opacity = parseFloat(style.opacity);
        if (opacity === 0 && (cur !== el || style.pointerEvents === "none")) return false;
        cur = cur.parentElement;
      }
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const kindOf = (el: Element): ControlKind => {
      const role = el.getAttribute("role");
      switch (role) {
        case "button":
        case "tab":
        case "switch":
        case "textbox":
        case "combobox":
        case "menuitem":
        case "link":
        case "checkbox":
        case "radio":
        case "slider":
          return role;
      }
      const tag = el.tagName.toLowerCase();
      if (tag === "button" || tag === "summary") return "button";
      if (tag === "a") return "link";
      if (tag === "textarea") return "textbox";
      if (tag === "select") return "combobox";
      if (tag === "input") {
        const type = (el.getAttribute("type") ?? "text").toLowerCase();
        if (type === "radio") return "radio";
        if (type === "checkbox") return "checkbox";
        return "input";
      }
      const ce = el.getAttribute("contenteditable");
      if (ce === "" || ce === "true") return "textbox";
      return "focusable";
    };

    const labelOf = (el: Element): string => {
      if (el.tagName.toLowerCase() === "input" && el.getAttribute("type") === "radio") {
        const name = el.getAttribute("name") ?? "";
        const value = el.getAttribute("value") ?? "";
        if (name && value) return `${name}=${value}`;
      }
      const aria = el.getAttribute("aria-label")?.trim();
      if (aria) return aria;
      const text = el.textContent?.replace(/\s+/g, " ").trim();
      if (text) return text;
      const title = el.getAttribute("title")?.trim();
      if (title) return title;
      return el.tagName.toLowerCase();
    };

    const headerControls: AllowedSettingsControl[] = [];
    const titlebar = root.querySelector(".settings-titlebar");
    if (titlebar) {
      for (const el of titlebar.querySelectorAll(selector)) {
        if (!isVisible(el)) continue;
        headerControls.push({ kind: kindOf(el), label: labelOf(el) });
      }
    }

    const navTabs: string[] = [];
    const nav = root.querySelector(".settings-nav");
    if (nav) {
      for (const el of nav.querySelectorAll(selector)) {
        if (!isVisible(el)) continue;
        navTabs.push(labelOf(el));
      }
    }

    const labels: string[] = [];
    const controls: AllowedSettingsControl[] = [];
    const content = root.querySelector(".settings-content");
    if (content) {
      for (const el of content.querySelectorAll(".setting-label")) {
        if (!isVisible(el)) continue;
        const text = el.textContent?.replace(/\s+/g, " ").trim();
        if (text) labels.push(text);
      }
      for (const el of content.querySelectorAll(selector)) {
        if (!isVisible(el)) continue;
        controls.push({ kind: kindOf(el), label: labelOf(el) });
      }
    }

    return { headerControls, navTabs, section: { labels, controls } };
  }, INTERACTIVE_SELECTOR);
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
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== "running"));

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
  }
});
