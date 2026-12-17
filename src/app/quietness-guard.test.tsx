// @vitest-environment jsdom
/**
 * 静かさのガード（G-029 / AC-R-1 / AC-R-2 / IDEA-005）の単体・結合テスト。
 *
 * - AC-R-1: ふだんの画面に常に見えている操作要素とその並びが許可一覧と一致すること、
 *   一覧にないボタン・入力・リンクの追加や並び替えで決定論的に失敗すること。
 * - AC-R-2: 設定画面（一般 / エディタ / 外観）の全項目・操作部品および
 *   `AppSettings` / `DEFAULT_SETTINGS` の定義が許可一覧と一致すること、
 *   一覧にない設定項目や設定キーの追加で決定論的に失敗すること。
 * - 許可一覧の全項目が実在する ADR / U-NNN / AUTO-NNN / 仕様書を根拠に持つこと。
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ALL_ALLOWED_NORMAL_CONTROL_ENTRIES,
  ALLOWED_SETTING_KEYS,
  ALLOWED_SETTINGS_HEADER_CONTROLS,
  ALLOWED_SETTINGS_SECTIONS,
  collectNormalScreenControls,
  collectSettingsModalSnapshot,
  diffControlSequence,
  diffSettingKeys,
  diffSettingsSection,
  diffStringSequence,
  expectedNormalControls,
  expectedSettingsSection,
} from "@/domain/quietness/allowlist";
import { App } from "./App";
import { SettingsModal } from "@/features/settings/SettingsModal";
import { documentService } from "@/services/document-service";
import * as native from "@/services/native-bridge";
import { externalWrite, resetFallback } from "@/services/native-bridge/browser-fallback";
import {
  DEFAULT_SETTINGS,
  settingsService,
  type AppSettings,
} from "@/services/settings-service";
import { workspaceService } from "@/services/workspace-service";

// コンパイル時ガード（AC-R-2）: AppSettings のキー集合（省略可能プロパティ含む）が許可一覧と完全一致すること。
type AllowedSettingKey = (typeof ALLOWED_SETTING_KEYS)[number]["key"];
type MissingSettingKey = Exclude<keyof AppSettings, AllowedSettingKey>;
type ExtraSettingKey = Exclude<AllowedSettingKey, keyof AppSettings>;
const _assertNoMissingSettingKey: MissingSettingKey extends never ? true : never = true;
const _assertNoExtraSettingKey: ExtraSettingKey extends never ? true : never = true;

// jsdom の Range には getClientRects が無く、CodeMirror の計測 rAF が未処理例外になる。
if (!("getClientRects" in Range.prototype)) {
  Object.defineProperty(Range.prototype, "getClientRects", {
    value: () => [] as unknown as DOMRectList,
  });
}
if (!("getBoundingClientRect" in Range.prototype)) {
  Object.defineProperty(Range.prototype, "getBoundingClientRect", {
    value: () => new DOMRect(),
  });
}

async function flushRender(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

// 遅延読み込み（CodeMirror など）の完了を待つ。短い時間の打ち切りは遅い CI で揺れるので、
// 現れるまで待ち、上限は異常時の打ち切りとして十分に長く取る。
async function waitForSelector(root: ParentNode, selector: string): Promise<Element> {
  return vi.waitFor(
    async () => {
      await act(async () => {
        await Promise.resolve();
      });
      const found = root.querySelector(selector);
      if (!found) throw new Error(`要素が現れませんでした: ${selector}`);
      return found;
    },
    { timeout: 15_000, interval: 10 },
  );
}

describe("AC-R-1: ふだんの画面の常設操作要素の許可一覧照合", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    resetFallback();
    externalWrite(
      "/notes/a.md",
      "---\ntitle: Quiet sample\ntags:\n  - quiet\n---\n\n# Quiet sample\n\nBody.\n",
    );
    externalWrite("/notes/c.md", "# Plain note\n\nNo frontmatter.\n");
    await native.saveWorkspaceMetadata({
      version: 1,
      archived: ["b.md"],
      pinned: [],
      lastOpened: "a.md",
      expandedFolders: [],
    });
    settingsService.store.set({ ...DEFAULT_SETTINGS });
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await documentService.close();
    workspaceService.store.set({ snapshot: null, metadata: null, activePath: null });
    settingsService.store.set({ ...DEFAULT_SETTINGS });
  });

  it("AC-R-1: 初期表示（折りたたみ）・展開・Front Matter なしの通常画面が許可一覧と完全一致する", async () => {
    await act(async () => {
      root.render(<App />);
    });
    await waitForSelector(host, ".cm-content");
    await waitForSelector(host, ".metadata-summary");
    await flushRender();

    // 1) 初期表示（折りたたみ Rail・Live・Front Matter あり・clean・問題なし）
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(host.querySelector('[role="menu"]')).toBeNull();
    expect(host.querySelector('[role="search"]')).toBeNull();
    expect(host.querySelector(".toast")).toBeNull();

    const collapsedActual = collectNormalScreenControls(host, { checkLayout: false });
    const collapsedExpected = expectedNormalControls({
      sidebar: "collapsed",
      editMode: "live",
      hasFrontmatter: true,
    });
    const collapsedDiff = diffControlSequence(collapsedActual, collapsedExpected);
    expect(collapsedDiff.ok, collapsedDiff.summary).toBe(true);

    // 2) サイドバーを展開した状態（Archive あり・Recent なし）
    const expandBtn = host.querySelector<HTMLButtonElement>('button[aria-label="サイドバーを開く"]')!;
    await act(async () => {
      expandBtn.click();
    });
    await flushRender();

    const expandedActual = collectNormalScreenControls(host, { checkLayout: false });
    const expandedExpected = expectedNormalControls({
      sidebar: "expanded",
      editMode: "live",
      hasFrontmatter: true,
      hasArchived: true,
      hasRecents: false,
    });
    const expandedDiff = diffControlSequence(expandedActual, expandedExpected);
    expect(expandedDiff.ok, expandedDiff.summary).toBe(true);

    // 3) Front Matter のない文書（c.md）ではメタデータボタンが出ない
    const plainRow = [...host.querySelectorAll<HTMLButtonElement>(".tree-row--file")].find(
      (btn) => btn.querySelector(".tree-label")?.textContent === "c.md",
    );
    expect(plainRow).toBeDefined();
    await act(async () => {
      plainRow!.click();
    });
    await flushRender();

    const noFmActual = collectNormalScreenControls(host, { checkLayout: false });
    const noFmExpected = expectedNormalControls({
      sidebar: "expanded",
      editMode: "live",
      hasFrontmatter: false,
      hasArchived: true,
      hasRecents: false,
    });
    const noFmDiff = diffControlSequence(noFmActual, noFmExpected);
    expect(noFmDiff.ok, noFmDiff.summary).toBe(true);
  });

  it("AC-R-1: 一覧にない常設ボタン・入力・リンク・行内ボタンの追加や並び替えを検出して失敗する", async () => {
    await act(async () => {
      root.render(<App />);
    });
    await waitForSelector(host, ".cm-content");
    await waitForSelector(host, ".metadata-summary");
    await flushRender();

    const baseline = expectedNormalControls({
      sidebar: "collapsed",
      editMode: "live",
      hasFrontmatter: true,
    });

    // (a) TopBar に未許可の常設ボタン（例:「履歴」）を増やす
    const extraTopBtn = document.createElement("button");
    extraTopBtn.type = "button";
    extraTopBtn.textContent = "履歴";
    host.querySelector(".top-actions")!.appendChild(extraTopBtn);
    const topDiff = diffControlSequence(
      collectNormalScreenControls(host, { checkLayout: false }),
      baseline,
    );
    expect(topDiff.ok).toBe(false);
    expect(topDiff.unexpected).toContain("topbar:button:履歴");
    extraTopBtn.remove();

    // (b) Sidebar に未許可の検索入力欄を増やす
    const extraInput = document.createElement("input");
    extraInput.type = "text";
    extraInput.setAttribute("aria-label", "クイック絞り込み");
    host.querySelector("aside.sidebar")!.appendChild(extraInput);
    const inputDiff = diffControlSequence(
      collectNormalScreenControls(host, { checkLayout: false }),
      baseline,
    );
    expect(inputDiff.ok).toBe(false);
    expect(inputDiff.unexpected).toContain("sidebar:input:クイック絞り込み");
    extraInput.remove();

    // (c) StatusBar に未許可のリンクを増やす
    const extraLink = document.createElement("a");
    extraLink.href = "#history";
    extraLink.textContent = "変更履歴";
    host.querySelector("footer.statusbar")!.appendChild(extraLink);
    const linkDiff = diffControlSequence(
      collectNormalScreenControls(host, { checkLayout: false }),
      baseline,
    );
    expect(linkDiff.ok).toBe(false);
    expect(linkDiff.unexpected).toContain("statusbar:link:変更履歴");
    extraLink.remove();

    // (d) 4 領域の外に浮遊ボタンを増やす
    const floatingBtn = document.createElement("button");
    floatingBtn.type = "button";
    floatingBtn.textContent = "ヘルプ";
    host.appendChild(floatingBtn);
    const outsideDiff = diffControlSequence(
      collectNormalScreenControls(host, { checkLayout: false }),
      baseline,
    );
    expect(outsideDiff.ok).toBe(false);
    expect(outsideDiff.unexpected).toContain("outside:button:ヘルプ");
    floatingBtn.remove();

    // (e) 既存の常設ボタンの並び順を入れ替えた場合も検出する
    const currentControls = collectNormalScreenControls(host, { checkLayout: false });
    const swapped = [...currentControls];
    const tocIdx = swapped.findIndex((c) => c.label === "目次");
    const paletteIdx = swapped.findIndex((c) => c.label === "コマンドパレット");
    const tmp = swapped[tocIdx]!;
    swapped[tocIdx] = swapped[paletteIdx]!;
    swapped[paletteIdx] = tmp;
    const orderDiff = diffControlSequence(swapped, baseline);
    expect(orderDiff.ok).toBe(false);
    expect(orderDiff.orderChanged).toBe(true);

    // (f) 展開サイドバーのファイル行の間に未許可の行内ボタンを増やす
    const expandBtn = host.querySelector<HTMLButtonElement>('button[aria-label="サイドバーを開く"]')!;
    await act(async () => {
      expandBtn.click();
    });
    await flushRender();
    const firstFileRow = host.querySelector<HTMLButtonElement>(
      "nav.tree > section.tree-section:nth-of-type(2) .tree-row--file",
    )!;
    const inlineBtn = document.createElement("button");
    inlineBtn.type = "button";
    inlineBtn.textContent = "削除";
    firstFileRow.insertAdjacentElement("afterend", inlineBtn);
    const expandedBaseline = expectedNormalControls({
      sidebar: "expanded",
      editMode: "live",
      hasFrontmatter: true,
      hasArchived: true,
      hasRecents: false,
    });
    const inlineDiff = diffControlSequence(
      collectNormalScreenControls(host, { checkLayout: false }),
      expandedBaseline,
    );
    expect(inlineDiff.ok).toBe(false);
    expect(inlineDiff.unexpected).toContain("sidebar:button:削除");
    inlineBtn.remove();
  });
});

describe("AC-R-2: 設定項目（UI・定義）の許可一覧照合", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    settingsService.store.set({ ...DEFAULT_SETTINGS });
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    settingsService.store.set({ ...DEFAULT_SETTINGS });
  });

  it("AC-R-2: SettingsModal の全セクション（一般 / エディタ / 外観）の項目・操作部品が許可一覧と一致する", async () => {
    for (const contextMenuSupported of [false, true]) {
      vi.spyOn(native, "contextMenuStatus").mockResolvedValue({
        supported: contextMenuSupported,
        enabled: false,
      });

      await act(async () => {
        root.render(<SettingsModal onClose={() => {}} />);
      });
      await flushRender();

      const dialog = host.querySelector('[role="dialog"]')!;
      const expectedHeader = ALLOWED_SETTINGS_HEADER_CONTROLS.map((c) => `${c.kind}:${c.label}`);
      const expectedNav = ALLOWED_SETTINGS_SECTIONS.map((s) => s.navLabel);

      for (const section of ALLOWED_SETTINGS_SECTIONS) {
        const navBtn = [...dialog.querySelectorAll<HTMLButtonElement>(".settings-nav button")].find(
          (b) => b.textContent?.trim() === section.navLabel,
        );
        expect(navBtn).toBeDefined();
        await act(async () => {
          navBtn!.click();
        });
        await flushRender(2);

        const snap = collectSettingsModalSnapshot(dialog, { checkLayout: false });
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

        const expectedSec = expectedSettingsSection(section.id, { contextMenuSupported });
        const secDiff = diffSettingsSection(section.id, snap.section, expectedSec);
        expect(secDiff.ok, secDiff.summary).toBe(true);
      }

      await act(async () => {
        root.render(null);
      });
      vi.restoreAllMocks();
    }
  });

  it("AC-R-2: DEFAULT_SETTINGS の全キーが許可一覧と一致し、一覧にない設定項目・設定キーの追加を検出して失敗する", async () => {
    // 0) 型の照合（AppSettings と許可キーの過不足はコンパイル時に止まる）
    expect([_assertNoMissingSettingKey, _assertNoExtraSettingKey]).toEqual([true, true]);
    // 1) DEFAULT_SETTINGS の実キー照合
    const keysDiff = diffSettingKeys(Object.keys(DEFAULT_SETTINGS));
    expect(keysDiff.ok, keysDiff.summary).toBe(true);

    // 2) 未許可の設定キー追加を検出する
    const extraKeyDiff = diffSettingKeys([...Object.keys(DEFAULT_SETTINGS), "historyRetentionDays"]);
    expect(extraKeyDiff.ok).toBe(false);
    expect(extraKeyDiff.unexpected).toEqual(["historyRetentionDays"]);

    // 3) SettingsModal に未許可の設定行・未許可ボタン・未許可タブが足された場合を検出する
    vi.spyOn(native, "contextMenuStatus").mockResolvedValue({ supported: false, enabled: false });
    await act(async () => {
      root.render(<SettingsModal onClose={() => {}} />);
    });
    await flushRender();

    const dialog = host.querySelector('[role="dialog"]')!;
    const expectedGeneral = expectedSettingsSection("general", { contextMenuSupported: false });

    // (a) 未許可の setting-row を足す
    const extraRow = document.createElement("div");
    extraRow.className = "setting-row";
    extraRow.innerHTML =
      '<div class="setting-copy"><div class="setting-label">履歴の自動保存</div></div>' +
      '<button type="button" role="switch" aria-checked="true" aria-label="履歴の自動保存"></button>';
    dialog.querySelector(".settings-content")!.appendChild(extraRow);
    const rowDiff = diffSettingsSection(
      "general",
      collectSettingsModalSnapshot(dialog, { checkLayout: false }).section,
      expectedGeneral,
    );
    expect(rowDiff.ok).toBe(false);
    expect(rowDiff.unexpected).toContain("履歴の自動保存");
    expect(rowDiff.unexpected).toContain("switch:履歴の自動保存");
    extraRow.remove();

    // (b) setting-row を使わずに生のボタンだけ足す
    const rawBtn = document.createElement("button");
    rawBtn.type = "button";
    rawBtn.textContent = "履歴をすべて消す";
    dialog.querySelector(".settings-content")!.appendChild(rawBtn);
    const rawBtnDiff = diffSettingsSection(
      "general",
      collectSettingsModalSnapshot(dialog, { checkLayout: false }).section,
      expectedGeneral,
    );
    expect(rawBtnDiff.ok).toBe(false);
    expect(rawBtnDiff.unexpected).toContain("button:履歴をすべて消す");
    rawBtn.remove();

    // (c) 未許可のナビゲーションタブを足す
    const extraTab = document.createElement("button");
    extraTab.type = "button";
    extraTab.textContent = "履歴";
    dialog.querySelector(".settings-nav")!.appendChild(extraTab);
    const navDiff = diffStringSequence(
      collectSettingsModalSnapshot(dialog, { checkLayout: false }).navTabs,
      ALLOWED_SETTINGS_SECTIONS.map((s) => s.navLabel),
      "設定セクションの一覧が許可一覧と一致しません（AC-R-2）",
    );
    expect(navDiff.ok).toBe(false);
    expect(navDiff.unexpected).toEqual(["履歴"]);
    extraTab.remove();
  });

  it("AC-R-1 AC-R-2: 許可一覧の全項目が実在する ADR・U 決定・AUTO 決定・仕様書を根拠に持つ", () => {
    const repoRoot = resolve(process.cwd());
    const adrNumbers = new Set(
      readdirSync(resolve(repoRoot, ".specs/decisions"))
        .map((name) => name.match(/^(\d+)-.*\.md$/)?.[1])
        .filter((n): n is string => Boolean(n)),
    );
    const openDecisions = readFileSync(resolve(repoRoot, ".specs/product/open-decisions.md"), "utf8");
    const implDecisions = readFileSync(resolve(repoRoot, "IMPLEMENTATION-DECISIONS.md"), "utf8");
    const uiSpecExists = existsSync(resolve(repoRoot, ".specs/ui/ui-spec.md"));
    const reqSpecExists = existsSync(resolve(repoRoot, ".specs/product/requirements.md"));

    const allRationales: { name: string; rationale: string }[] = [
      ...ALL_ALLOWED_NORMAL_CONTROL_ENTRIES.map((e) => ({
        name: `${e.region}:${e.kind}:${e.label}`,
        rationale: e.rationale,
      })),
      ...ALLOWED_SETTINGS_HEADER_CONTROLS.map((e) => ({
        name: `settings-header:${e.label}`,
        rationale: e.rationale,
      })),
      ...ALLOWED_SETTINGS_SECTIONS.flatMap((sec) => [
        { name: `settings-nav:${sec.navLabel}`, rationale: sec.rationale },
        ...sec.items.map((item) => ({
          name: `settings:${sec.id}:${item.label}`,
          rationale: item.rationale,
        })),
      ]),
      ...ALLOWED_SETTING_KEYS.map((k) => ({
        name: `setting-key:${k.key}`,
        rationale: k.rationale,
      })),
    ];

    const broken: string[] = [];
    for (const { name, rationale } of allRationales) {
      const tokens = rationale
        .split("/")
        .map((t) => t.trim())
        .filter(Boolean);
      if (tokens.length === 0) {
        broken.push(`${name}: rationale が空`);
        continue;
      }
      for (const token of tokens) {
        const adr = token.match(/^ADR-(\d{3})$/);
        if (adr) {
          if (!adrNumbers.has(adr[1]!)) broken.push(`${name}: ${token} が .specs/decisions/ に無い`);
          continue;
        }
        const u = token.match(/^U-\d{3}$/);
        if (u) {
          if (!openDecisions.includes(token)) broken.push(`${name}: ${token} が open-decisions.md に無い`);
          continue;
        }
        const auto = token.match(/^AUTO-\d{3}$/);
        if (auto) {
          if (!implDecisions.includes(token)) broken.push(`${name}: ${token} が IMPLEMENTATION-DECISIONS.md に無い`);
          continue;
        }
        if (token === "ui-spec.md") {
          if (!uiSpecExists) broken.push(`${name}: .specs/ui/ui-spec.md が無い`);
          continue;
        }
        if (token === "requirements.md") {
          if (!reqSpecExists) broken.push(`${name}: .specs/product/requirements.md が無い`);
          continue;
        }
        broken.push(`${name}: 未知の根拠書式「${token}」（ADR-NNN / U-NNN / AUTO-NNN / ui-spec.md / requirements.md を使う）`);
      }
    }

    expect(broken).toEqual([]);
  });
});
