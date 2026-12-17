/**
 * 静かさのガード（AC-R-1 / AC-R-2 / IDEA-005）の許可一覧と照合ロジック。
 *
 * テスト・E2E 専用（本番コードから import しないため、本番バンドルサイズは増えない）。
 *
 * 新しい常設 UI（AC-R-1）や新しい設定項目（AC-R-2）を足すときは、
 * 先に ADR（.specs/decisions/）または IMPLEMENTATION-DECISIONS.md に理由を残し、
 * その根拠 ID を `rationale` に添えてこの許可一覧を更新する。
 */

export type ScreenRegion = "sidebar" | "topbar" | "workspace" | "statusbar" | "outside";

export type ControlKind =
  | "button"
  | "tab"
  | "switch"
  | "textbox"
  | "combobox"
  | "menuitem"
  | "link"
  | "checkbox"
  | "radio"
  | "slider"
  | "input"
  | "focusable"
  | "data-rows";

export interface ControlDescriptor {
  region: ScreenRegion;
  kind: ControlKind;
  label: string;
}

export interface AllowedControlEntry extends ControlDescriptor {
  /** 許可の根拠（ADR-NNN / U-NNN / AUTO-NNN / ui-spec.md など）。 */
  rationale: string;
}

export interface NormalScreenOptions {
  sidebar: "collapsed" | "expanded";
  editMode: "live" | "source";
  hasFrontmatter: boolean;
  /** 展開時のみ有効。アーカイブ済みのノートが 1 件以上あるか。 */
  hasArchived?: boolean;
  /** 展開時のみ有効。Workspace 外の最近のファイルが 1 件以上あるか。 */
  hasRecents?: boolean;
  /** Tauri 実アプリでカスタムタイトルバーの WindowControls が出ているか。 */
  nativeWindowControls?: boolean;
}

/**
 * 画面上の操作要素（ボタン・入力・リンク・フォーカス可能部品）を漏れなく拾うセレクタ。
 * E2E（Playwright）と単体テスト（jsdom）の両方で同じセレクタを使う。
 */
export const INTERACTIVE_SELECTOR = [
  "button",
  "input",
  "textarea",
  "select",
  "a[href]",
  "summary",
  "[role='button']",
  "[role='tab']",
  "[role='switch']",
  "[role='textbox']",
  "[role='combobox']",
  "[role='menuitem']",
  "[role='link']",
  "[role='checkbox']",
  "[role='radio']",
  "[role='slider']",
  "[contenteditable='true']",
  "[contenteditable='']",
  "[tabindex]:not([tabindex='-1'])",
].join(", ");

/* ---------------------------------------------------------------- *
 * AC-R-1: ふだんの画面の常設操作要素（並び順ごと固定）
 * ---------------------------------------------------------------- */

const COLLAPSED_SIDEBAR_CONTROLS: readonly AllowedControlEntry[] = [
  { region: "sidebar", kind: "button", label: "サイドバーを開く", rationale: "ADR-006 / ADR-027" },
  { region: "sidebar", kind: "button", label: "Workspace を切り替える", rationale: "ADR-016 / ADR-027" },
  { region: "sidebar", kind: "button", label: "ノート", rationale: "ADR-006 / ADR-027" },
  { region: "sidebar", kind: "button", label: "新規ノート", rationale: "ADR-006 / ADR-027" },
  { region: "sidebar", kind: "button", label: "アーカイブ", rationale: "ADR-023 / ADR-027" },
  { region: "sidebar", kind: "button", label: "設定", rationale: "ADR-006 / ADR-027" },
];

const EXPANDED_SIDEBAR_BASE_CONTROLS: readonly AllowedControlEntry[] = [
  { region: "sidebar", kind: "button", label: "サイドバーを閉じる", rationale: "ADR-006 / ADR-027" },
  { region: "sidebar", kind: "button", label: "Workspace を切り替える", rationale: "ADR-016 / ADR-027" },
  { region: "sidebar", kind: "button", label: "現在のワークスペース", rationale: "ADR-016" },
  { region: "sidebar", kind: "button", label: "新規ノート", rationale: "ADR-006 / ADR-027" },
  { region: "sidebar", kind: "data-rows", label: "ノート一覧", rationale: "U-024 / ADR-019" },
];

const EXPANDED_SIDEBAR_ARCHIVE_CONTROL: AllowedControlEntry = {
  region: "sidebar",
  kind: "button",
  label: "アーカイブ",
  rationale: "ADR-023",
};

const EXPANDED_SIDEBAR_RECENT_CONTROL: AllowedControlEntry = {
  region: "sidebar",
  kind: "button",
  label: "最近のファイル",
  rationale: "ADR-013",
};

const EXPANDED_SIDEBAR_SETTINGS_CONTROL: AllowedControlEntry = {
  region: "sidebar",
  kind: "button",
  label: "設定",
  rationale: "ADR-006",
};

const TOPBAR_WRITE_LIVE: AllowedControlEntry = {
  region: "topbar",
  kind: "tab",
  label: "Live",
  rationale: "ADR-030",
};

const TOPBAR_WRITE_SOURCE: AllowedControlEntry = {
  region: "topbar",
  kind: "tab",
  label: "Source",
  rationale: "ADR-030",
};

const TOPBAR_COMMON_CONTROLS: readonly AllowedControlEntry[] = [
  { region: "topbar", kind: "tab", label: "Split", rationale: "ADR-012" },
  { region: "topbar", kind: "tab", label: "Read", rationale: "ADR-001 / ui-spec.md" },
  { region: "topbar", kind: "button", label: "目次", rationale: "ADR-005" },
  { region: "topbar", kind: "button", label: "コマンドパレット", rationale: "AUTO-015" },
  { region: "topbar", kind: "button", label: "その他", rationale: "U-018" },
];

const TOPBAR_NATIVE_WINDOW_CONTROLS: readonly AllowedControlEntry[] = [
  { region: "topbar", kind: "button", label: "最小化", rationale: "ADR-010" },
  { region: "topbar", kind: "button", label: "最大化", rationale: "ADR-010" },
  { region: "topbar", kind: "button", label: "閉じる", rationale: "ADR-010" },
];

const WORKSPACE_TITLE_CONTROL: AllowedControlEntry = {
  region: "workspace",
  kind: "textbox",
  label: "ファイル名",
  rationale: "ADR-008",
};

const WORKSPACE_METADATA_CONTROL: AllowedControlEntry = {
  region: "workspace",
  kind: "button",
  label: "メタデータ",
  rationale: "ADR-002 / U-018",
};

const WORKSPACE_EDITOR_CONTROL: AllowedControlEntry = {
  region: "workspace",
  kind: "textbox",
  label: "Markdown エディタ",
  rationale: "ADR-007",
};

const STATUSBAR_CONTROLS: readonly AllowedControlEntry[] = [
  { region: "statusbar", kind: "button", label: "文字数・語数切替", rationale: "U-030" },
];

/** 許可一覧に含まれるすべての常設操作要素（根拠の実在チェック用）。 */
export const ALL_ALLOWED_NORMAL_CONTROL_ENTRIES: readonly AllowedControlEntry[] = [
  ...COLLAPSED_SIDEBAR_CONTROLS,
  ...EXPANDED_SIDEBAR_BASE_CONTROLS,
  EXPANDED_SIDEBAR_ARCHIVE_CONTROL,
  EXPANDED_SIDEBAR_RECENT_CONTROL,
  EXPANDED_SIDEBAR_SETTINGS_CONTROL,
  TOPBAR_WRITE_LIVE,
  TOPBAR_WRITE_SOURCE,
  ...TOPBAR_COMMON_CONTROLS,
  ...TOPBAR_NATIVE_WINDOW_CONTROLS,
  WORKSPACE_TITLE_CONTROL,
  WORKSPACE_METADATA_CONTROL,
  WORKSPACE_EDITOR_CONTROL,
  ...STATUSBAR_CONTROLS,
];

/** 指定した「ふだんの画面」条件で許可される操作要素の一覧（DOM の並び順）。 */
export function expectedNormalControls(options: NormalScreenOptions): ControlDescriptor[] {
  const entries: AllowedControlEntry[] = [];

  if (options.sidebar === "collapsed") {
    entries.push(...COLLAPSED_SIDEBAR_CONTROLS);
  } else {
    entries.push(...EXPANDED_SIDEBAR_BASE_CONTROLS);
    if (options.hasArchived) entries.push(EXPANDED_SIDEBAR_ARCHIVE_CONTROL);
    if (options.hasRecents) entries.push(EXPANDED_SIDEBAR_RECENT_CONTROL);
    entries.push(EXPANDED_SIDEBAR_SETTINGS_CONTROL);
  }

  entries.push(options.editMode === "live" ? TOPBAR_WRITE_LIVE : TOPBAR_WRITE_SOURCE);
  entries.push(...TOPBAR_COMMON_CONTROLS);
  if (options.nativeWindowControls) entries.push(...TOPBAR_NATIVE_WINDOW_CONTROLS);

  entries.push(WORKSPACE_TITLE_CONTROL);
  if (options.hasFrontmatter) entries.push(WORKSPACE_METADATA_CONTROL);
  entries.push(WORKSPACE_EDITOR_CONTROL);

  entries.push(...STATUSBAR_CONTROLS);

  return entries.map(({ region, kind, label }) => ({ region, kind, label }));
}

export function formatControl(control: ControlDescriptor): string {
  return `${control.region}:${control.kind}:${control.label}`;
}

export interface SequenceDiffResult {
  ok: boolean;
  unexpected: string[];
  missing: string[];
  orderChanged: boolean;
  summary: string;
}

/** 実際の操作要素の並びと許可一覧を厳密照合する（順序違い・増減をすべて検出）。 */
export function diffControlSequence(
  actual: readonly ControlDescriptor[],
  allowed: readonly ControlDescriptor[],
  guidance = "新しい常設 UI を足すには ADR または IMPLEMENTATION-DECISIONS.md に記録したうえで許可一覧を更新してください（AC-R-1）",
): SequenceDiffResult {
  const actualKeys = actual.map(formatControl);
  const allowedKeys = allowed.map(formatControl);

  const remainingAllowed = [...allowedKeys];
  const unexpected: string[] = [];
  for (const key of actualKeys) {
    const idx = remainingAllowed.indexOf(key);
    if (idx >= 0) remainingAllowed.splice(idx, 1);
    else unexpected.push(key);
  }
  const missing = remainingAllowed;

  const sameLengthAndMembers = unexpected.length === 0 && missing.length === 0;
  const orderChanged =
    sameLengthAndMembers && actualKeys.some((key, index) => key !== allowedKeys[index]);
  const ok = sameLengthAndMembers && !orderChanged;

  if (ok) {
    return { ok: true, unexpected: [], missing: [], orderChanged: false, summary: "一致" };
  }

  const lines: string[] = [guidance];
  if (unexpected.length > 0) lines.push(`許可一覧にない要素: ${unexpected.join(", ")}`);
  if (missing.length > 0) lines.push(`許可一覧から欠けた要素: ${missing.join(", ")}`);
  if (orderChanged) {
    lines.push(`並び順が一致しません:\n  実際: ${actualKeys.join(" -> ")}\n  許可: ${allowedKeys.join(" -> ")}`);
  }
  return { ok: false, unexpected, missing, orderChanged, summary: lines.join("\n") };
}

/* ---------------------------------------------------------------- *
 * AC-R-2: 設定項目（UI と AppSettings 定義）の許可一覧
 * ---------------------------------------------------------------- */

export type SettingsPageId = "general" | "editor" | "appearance";

export interface AllowedSettingsControl {
  kind: ControlKind;
  label: string;
}

export interface AllowedSettingsItem {
  label: string;
  controls: readonly AllowedSettingsControl[];
  /** Windows 実アプリ限定など条件付きで出る項目。 */
  onlyWhenContextMenuSupported?: boolean;
  rationale: string;
}

export interface AllowedSettingsSection {
  id: SettingsPageId;
  navLabel: string;
  rationale: string;
  items: readonly AllowedSettingsItem[];
}

export const ALLOWED_SETTINGS_HEADER_CONTROLS: readonly (AllowedSettingsControl & {
  rationale: string;
})[] = [{ kind: "button", label: "完了", rationale: "ui-spec.md" }];

export const ALLOWED_SETTINGS_SECTIONS: readonly AllowedSettingsSection[] = [
  {
    id: "general",
    navLabel: "一般",
    rationale: "ui-spec.md",
    items: [
      {
        label: "自動保存",
        controls: [{ kind: "switch", label: "自動保存" }],
        rationale: "ADR-003 / U-008",
      },
      {
        label: "起動時に前回のノートを開く",
        controls: [{ kind: "switch", label: "起動時に前回のノートを開く" }],
        rationale: "U-012",
      },
      {
        label: "右クリックメニューに追加",
        controls: [{ kind: "switch", label: "右クリックメニューに追加" }],
        onlyWhenContextMenuSupported: true,
        rationale: "ADR-014",
      },
      {
        label: "コマンドパレット",
        controls: [],
        rationale: "AUTO-015",
      },
    ],
  },
  {
    id: "editor",
    navLabel: "エディタ",
    rationale: "ui-spec.md",
    items: [
      {
        label: "文字サイズ",
        controls: [{ kind: "combobox", label: "文字サイズ" }],
        rationale: "ui-spec.md",
      },
      {
        label: "行の折り返し",
        controls: [{ kind: "switch", label: "行の折り返し" }],
        rationale: "ui-spec.md",
      },
      {
        label: "スペルチェック",
        controls: [{ kind: "switch", label: "スペルチェック" }],
        rationale: "ui-spec.md",
      },
      {
        label: "タブ幅",
        controls: [{ kind: "combobox", label: "タブ幅" }],
        rationale: "ui-spec.md",
      },
      {
        label: "スクロールを同期",
        controls: [{ kind: "switch", label: "スクロールを同期" }],
        rationale: "ADR-012",
      },
      {
        label: "フォーカスモード",
        controls: [{ kind: "switch", label: "フォーカスモード" }],
        rationale: "ADR-034",
      },
      {
        label: "タイプライターモード",
        controls: [{ kind: "switch", label: "タイプライターモード" }],
        rationale: "ADR-034",
      },
      {
        label: "集中表示",
        controls: [{ kind: "switch", label: "集中表示" }],
        rationale: "ADR-034",
      },
      {
        label: "全角の英数字と記号を半角にする",
        controls: [{ kind: "switch", label: "全角の英数字と記号を半角にする" }],
        rationale: "ADR-022",
      },
      {
        label: "区切り記号も半角にする",
        controls: [{ kind: "switch", label: "区切り記号も半角にする" }],
        rationale: "ADR-022",
      },
    ],
  },
  {
    id: "appearance",
    navLabel: "外観",
    rationale: "ui-spec.md",
    items: [
      {
        label: "表示モード",
        controls: [
          { kind: "button", label: "システム" },
          { kind: "button", label: "ライト" },
          { kind: "button", label: "ダーク" },
        ],
        rationale: "ADR-004",
      },
      {
        label: "カラーテーマ",
        controls: [
          { kind: "radio", label: "palette=mist" },
          { kind: "radio", label: "palette=ocean" },
          { kind: "radio", label: "palette=iris" },
          { kind: "radio", label: "palette=sakura" },
          { kind: "radio", label: "palette=amber" },
          { kind: "radio", label: "palette=clay" },
          { kind: "radio", label: "palette=olive" },
          { kind: "radio", label: "palette=graphite" },
        ],
        rationale: "ADR-032",
      },
      {
        label: "プレビューの書体",
        controls: [{ kind: "combobox", label: "プレビューの書体" }],
        rationale: "ui-spec.md",
      },
      {
        label: "サイドバーを詰める",
        controls: [{ kind: "switch", label: "サイドバーを詰める" }],
        rationale: "ui-spec.md",
      },
      {
        label: "作成日時を表示",
        controls: [{ kind: "switch", label: "作成日時を表示" }],
        rationale: "ADR-019",
      },
    ],
  },
];

export interface SettingsSectionSnapshot {
  labels: string[];
  controls: AllowedSettingsControl[];
}

export function expectedSettingsSection(
  pageId: SettingsPageId,
  options: { contextMenuSupported: boolean },
): SettingsSectionSnapshot {
  const section = ALLOWED_SETTINGS_SECTIONS.find((s) => s.id === pageId);
  if (!section) throw new Error(`未知の設定セクション: ${pageId}`);
  const items = section.items.filter(
    (item) => !item.onlyWhenContextMenuSupported || options.contextMenuSupported,
  );
  return {
    labels: items.map((item) => item.label),
    controls: items.flatMap((item) => item.controls.map((c) => ({ ...c }))),
  };
}

export function diffStringSequence(
  actual: readonly string[],
  allowed: readonly string[],
  guidance: string,
): SequenceDiffResult {
  const remainingAllowed = [...allowed];
  const unexpected: string[] = [];
  for (const item of actual) {
    const idx = remainingAllowed.indexOf(item);
    if (idx >= 0) remainingAllowed.splice(idx, 1);
    else unexpected.push(item);
  }
  const missing = remainingAllowed;
  const sameLengthAndMembers = unexpected.length === 0 && missing.length === 0;
  const orderChanged = sameLengthAndMembers && actual.some((item, i) => item !== allowed[i]);
  const ok = sameLengthAndMembers && !orderChanged;

  if (ok) {
    return { ok: true, unexpected: [], missing: [], orderChanged: false, summary: "一致" };
  }

  const lines: string[] = [guidance];
  if (unexpected.length > 0) lines.push(`許可一覧にない項目: ${unexpected.join(", ")}`);
  if (missing.length > 0) lines.push(`許可一覧から欠けた項目: ${missing.join(", ")}`);
  if (orderChanged) {
    lines.push(`並び順が一致しません:\n  実際: ${actual.join(" -> ")}\n  許可: ${allowed.join(" -> ")}`);
  }
  return { ok: false, unexpected, missing, orderChanged, summary: lines.join("\n") };
}

export function diffSettingsSection(
  pageId: SettingsPageId,
  actual: SettingsSectionSnapshot,
  allowed: SettingsSectionSnapshot,
): SequenceDiffResult {
  const guidance = `設定（${pageId}）の項目・操作部品が許可一覧と一致しません。v0.3.0 で増える設定項目は 0 です。増やすには ADR または IMPLEMENTATION-DECISIONS.md の更新が必要です（AC-R-2）`;
  const labelDiff = diffStringSequence(actual.labels, allowed.labels, guidance);
  const controlDiff = diffStringSequence(
    actual.controls.map((c) => `${c.kind}:${c.label}`),
    allowed.controls.map((c) => `${c.kind}:${c.label}`),
    guidance,
  );
  const unexpected = [...labelDiff.unexpected, ...controlDiff.unexpected];
  const missing = [...labelDiff.missing, ...controlDiff.missing];
  const orderChanged = labelDiff.orderChanged || controlDiff.orderChanged;
  const ok = labelDiff.ok && controlDiff.ok;
  if (ok) return { ok: true, unexpected: [], missing: [], orderChanged: false, summary: "一致" };
  const parts: string[] = [];
  if (!labelDiff.ok) parts.push(`[ラベル]\n${labelDiff.summary}`);
  if (!controlDiff.ok) parts.push(`[操作部品]\n${controlDiff.summary}`);
  return { ok: false, unexpected, missing, orderChanged, summary: parts.join("\n") };
}

/** `AppSettings` / `DEFAULT_SETTINGS` の許可キー一覧（v0.3.0 で増える設定項目は 0）。 */
export const ALLOWED_SETTING_KEYS = [
  /* General */
  { key: "autosave", exposedInUi: true, rationale: "ADR-003 / U-008" },
  { key: "openLastNoteOnLaunch", exposedInUi: true, rationale: "U-012" },
  { key: "defaultLocation", exposedInUi: false, rationale: "requirements.md" },
  { key: "lastWorkspace", exposedInUi: false, rationale: "U-012" },

  /* Editor */
  { key: "fontSize", exposedInUi: true, rationale: "ui-spec.md" },
  { key: "lineWrap", exposedInUi: true, rationale: "ui-spec.md" },
  { key: "spellCheck", exposedInUi: true, rationale: "ui-spec.md" },
  { key: "tabWidth", exposedInUi: true, rationale: "ui-spec.md" },
  { key: "syncScroll", exposedInUi: true, rationale: "ADR-012" },
  { key: "halfWidthAscii", exposedInUi: true, rationale: "ADR-022" },
  { key: "halfWidthSeparators", exposedInUi: true, rationale: "ADR-022" },
  { key: "focusMode", exposedInUi: true, rationale: "ADR-034" },
  { key: "typewriterMode", exposedInUi: true, rationale: "ADR-034" },
  { key: "zenMode", exposedInUi: true, rationale: "ADR-034" },

  /* Appearance */
  { key: "theme", exposedInUi: true, rationale: "ADR-004" },
  { key: "palette", exposedInUi: true, rationale: "ADR-032" },
  { key: "previewTypeface", exposedInUi: true, rationale: "ui-spec.md" },
  { key: "compactSidebar", exposedInUi: true, rationale: "ui-spec.md" },
  { key: "showCreatedAt", exposedInUi: true, rationale: "ADR-019" },

  /* UI 状態・履歴（設定画面には出さない永続状態） */
  { key: "sidebarCollapsed", exposedInUi: false, rationale: "ADR-006 / AUTO-062" },
  { key: "viewMode", exposedInUi: false, rationale: "ADR-012" },
  { key: "editMode", exposedInUi: false, rationale: "ADR-030" },
  { key: "countMode", exposedInUi: false, rationale: "U-030" },
  { key: "searchIncludeArchived", exposedInUi: false, rationale: "ADR-011" },
  { key: "recentFiles", exposedInUi: false, rationale: "ADR-013" },
  { key: "cursorPositions", exposedInUi: false, rationale: "AUTO-045" },
  { key: "workspaces", exposedInUi: false, rationale: "ADR-015 / ADR-016" },
] as const;

export function diffSettingKeys(
  actualKeys: readonly string[],
  allowedKeys: readonly string[] = ALLOWED_SETTING_KEYS.map((entry) => entry.key),
): SequenceDiffResult {
  const allowedSet = new Set(allowedKeys);
  const actualSet = new Set(actualKeys);
  const unexpected = actualKeys.filter((k) => !allowedSet.has(k));
  const missing = allowedKeys.filter((k) => !actualSet.has(k));
  const ok = unexpected.length === 0 && missing.length === 0;
  if (ok) return { ok: true, unexpected: [], missing: [], orderChanged: false, summary: "一致" };
  const lines = [
    "AppSettings / DEFAULT_SETTINGS のキーが許可一覧と一致しません。新しい設定キーを足すには ADR または IMPLEMENTATION-DECISIONS.md の更新が必要です（AC-R-2）",
  ];
  if (unexpected.length > 0) lines.push(`許可一覧にないキー: ${unexpected.join(", ")}`);
  if (missing.length > 0) lines.push(`許可一覧から欠けたキー: ${missing.join(", ")}`);
  return { ok: false, unexpected, missing, orderChanged: false, summary: lines.join("\n") };
}

/* ---------------------------------------------------------------- *
 * DOM 収集ヘルパー（jsdom 用。Playwright E2E でも同じ分類規則を使う）
 * ---------------------------------------------------------------- */

function isVisibleInDom(el: Element, checkLayout: boolean): boolean {
  if (el.closest("[hidden], [inert], [aria-hidden='true']")) return false;
  // Write モードの preview-pane は CSS で display: none になる（jsdom では CSS が読まれないため明示除外）。
  const workspace = el.closest("main.workspace");
  if (workspace?.getAttribute("data-mode") === "write" && el.closest(".preview-pane")) {
    return false;
  }
  if (!checkLayout) return true;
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
}

export function controlKindOf(el: Element): ControlKind {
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
}

function controlLabelOf(el: Element): string {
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
}

function regionOf(el: Element): ScreenRegion {
  if (el.closest("aside.sidebar")) return "sidebar";
  if (el.closest("header.topbar")) return "topbar";
  if (el.closest("main.workspace")) return "workspace";
  if (el.closest("footer.statusbar")) return "statusbar";
  return "outside";
}

/**
 * ふだんの画面で見えている全操作要素を DOM 順に収集する。
 *
 * - `.cm-content` 内の子孫（ユーザーが Markdown 本文に書いたリンクやチェックボックス）は文書データであり常設 UI ではないため除く。
 * - 展開サイドバーの「ノート」区分内のファイル行・フォルダ行は連続する 1 スロット（`data-rows:ノート一覧`）として畳み、
 *   途中に未許可ボタンが割り込んだ場合は分割されて検出されるようにする。
 */
export function collectNormalScreenControls(
  root: ParentNode,
  options: { checkLayout: boolean },
): ControlDescriptor[] {
  const result: ControlDescriptor[] = [];
  for (const el of root.querySelectorAll(INTERACTIVE_SELECTOR)) {
    if (!isVisibleInDom(el, options.checkLayout)) continue;
    // 本文内の Markdown ウィジェット（タスク・リンク等）はユーザー文書由来のため除く。Editor 本体は残す。
    if (el.closest(".cm-content") && !el.matches(".cm-content")) continue;

    const region = regionOf(el);

    // 展開サイドバーのノート一覧（動的データ行）。ボタン本体のみをデータ行として扱い、行内にボタンが増えたら通常要素として検出する。
    const treeSection = region === "sidebar" ? el.closest("nav.tree > section.tree-section") : null;
    const sectionHeading = treeSection
      ?.querySelector(":scope > .section-head > h2.section-label")
      ?.textContent?.trim();

    const inNotesSection =
      sectionHeading === "ノート" &&
      el.tagName.toLowerCase() === "button" &&
      el.matches(".tree-row--file, .tree-row--folder") &&
      !el.hasAttribute("aria-haspopup");

    if (inNotesSection) {
      const prev = result[result.length - 1];
      if (!(prev && prev.region === "sidebar" && prev.kind === "data-rows" && prev.label === "ノート一覧")) {
        result.push({ region: "sidebar", kind: "data-rows", label: "ノート一覧" });
      }
      continue;
    }

    // 展開サイドバーの現在ワークスペース行（フォルダ名が動的）。
    const isWorkspaceCurrentRow =
      sectionHeading === "ワークスペース" &&
      el.tagName.toLowerCase() === "button" &&
      el.matches(".tree-row--file[aria-haspopup='menu']");
    if (isWorkspaceCurrentRow) {
      result.push({ region: "sidebar", kind: "button", label: "現在のワークスペース" });
      continue;
    }

    // ステータスバーの文字数／語数トグル（数値が文書長で動的）。
    const isCountToggle =
      region === "statusbar" &&
      el.matches("button.status-button") &&
      el.getAttribute("title") === "文字数と語数を切り替える";
    if (isCountToggle) {
      result.push({ region: "statusbar", kind: "button", label: "文字数・語数切替" });
      continue;
    }

    result.push({
      region,
      kind: controlKindOf(el),
      label: controlLabelOf(el),
    });
  }
  return result;
}

/** 設定モーダル内のタイトルバー・ナビ・現在表示中セクションの項目と操作部品を収集する。 */
export function collectSettingsModalSnapshot(
  dialog: Element,
  options: { checkLayout: boolean },
): {
  headerControls: AllowedSettingsControl[];
  navTabs: string[];
  section: SettingsSectionSnapshot;
  strayControls: AllowedSettingsControl[];
} {
  const headerControls: AllowedSettingsControl[] = [];
  const titlebar = dialog.querySelector(".settings-titlebar");
  if (titlebar) {
    for (const el of titlebar.querySelectorAll(INTERACTIVE_SELECTOR)) {
      if (!isVisibleInDom(el, options.checkLayout)) continue;
      headerControls.push({ kind: controlKindOf(el), label: controlLabelOf(el) });
    }
  }

  const navTabs: string[] = [];
  const nav = dialog.querySelector(".settings-nav");
  if (nav) {
    for (const el of nav.querySelectorAll(INTERACTIVE_SELECTOR)) {
      if (!isVisibleInDom(el, options.checkLayout)) continue;
      navTabs.push(controlLabelOf(el));
    }
  }

  const labels: string[] = [];
  const controls: AllowedSettingsControl[] = [];
  const content = dialog.querySelector(".settings-content");
  if (content) {
    for (const el of content.querySelectorAll(".setting-label")) {
      if (!isVisibleInDom(el, options.checkLayout)) continue;
      const text = el.textContent?.replace(/\s+/g, " ").trim();
      if (text) labels.push(text);
    }
    for (const el of content.querySelectorAll(INTERACTIVE_SELECTOR)) {
      if (!isVisibleInDom(el, options.checkLayout)) continue;
      controls.push({ kind: controlKindOf(el), label: controlLabelOf(el) });
    }
  }

  // タイトルバー・ナビ・コンテンツの外（例: 新設フッター等）に置かれた操作部品も見逃さない。
  const strayControls: AllowedSettingsControl[] = [];
  for (const el of dialog.querySelectorAll(INTERACTIVE_SELECTOR)) {
    if (!isVisibleInDom(el, options.checkLayout)) continue;
    if (titlebar?.contains(el) || nav?.contains(el) || content?.contains(el)) continue;
    strayControls.push({ kind: controlKindOf(el), label: controlLabelOf(el) });
  }

  return { headerControls, navTabs, section: { labels, controls }, strayControls };
}
