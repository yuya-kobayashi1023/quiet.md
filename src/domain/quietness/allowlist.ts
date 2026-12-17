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
  | "searchbox"
  | "menuitemcheckbox"
  | "menuitemradio"
  | "option"
  | "treeitem"
  | "gridcell"
  | "spinbutton"
  | "scrollbar"
  | "input"
  | "label"
  | "embed"
  | "media"
  | "focusable"
  /** セレクタに当たらず、クリック系のハンドラだけを持つ要素。 */
  | "clickable"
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
 * 画面上の操作要素（ボタン・入力・リンク・埋め込み・編集できる領域）を拾うセレクタ。
 * ARIA の widget role（葉になるもの）を全部含める。タブ移動できる要素（tabindex >= 0）、
 * クリック系のハンドラだけを持つ要素、対応するコントロールが見えていない label、summary の無い details は
 * `scanQuietness` がセレクタとは別に拾う。
 */
export const INTERACTIVE_SELECTOR = [
  "button",
  "input",
  "textarea",
  "select",
  "a[href]",
  "area[href]",
  "summary",
  "iframe",
  "embed",
  "object",
  "video[controls]",
  "audio[controls]",
  "[contenteditable]:not([contenteditable='false'])",
  ...[
    "button",
    "tab",
    "switch",
    "textbox",
    "searchbox",
    "combobox",
    "menuitem",
    "menuitemcheckbox",
    "menuitemradio",
    "option",
    "treeitem",
    "gridcell",
    "link",
    "checkbox",
    "radio",
    "slider",
    "spinbutton",
    "scrollbar",
  ].map((role) => `[role='${role}']`),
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
  guidance = [
    "新しい常設 UI を足すには ADR または IMPLEMENTATION-DECISIONS.md に記録したうえで許可一覧を更新してください（AC-R-1）",
    "直し方: 部品そのものに aria-label を付けると、ラベルが文書の中身で変わらなくなり許可一覧に載せられます。",
    "容器（main.workspace など）にクリック系のハンドラを付けて落ちたときは、ハンドラを押す部品の側へ移すか、",
    "どうしても容器に要るなら aria-label を付けて決定を残し一覧に載せてください（docs/knowledge/dom-control-scan.md）",
  ].join("\n"),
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
 * DOM 収集（単体テストの jsdom と Playwright の実ブラウザで、同じ関数をそのまま使う）
 * ---------------------------------------------------------------- */

export interface QuietnessScanArgs {
  mode: "normal" | "settings";
  /** 計算済みスタイルと配置で可視を判定するか（jsdom は CSS を読まないので false）。 */
  checkLayout: boolean;
  selector: string;
  /**
   * 「ノート」区分でノート一覧にまとめてよいフォルダ行の名前（workspace のスナップショットにある実フォルダ）。
   * 無ければフォルダ行は 1 行ずつ数える（クラスと aria-expanded を借りただけの部品をまとめない）。
   */
  noteFolderNames?: readonly string[];
}

/**
 * `addEventListener` で付けたクリック系のリスナーを、要素のプロパティ（`__quietClickListeners`）に記録する。
 *
 * ref やエフェクトで付けたリスナーは React の props にも `onclick` にも出ないので、DOM からは見えない。
 * アプリより先に `EventTarget.prototype` を包んで記録し、`scanQuietness` が読む（PR #115 の独立レビュー指摘 1）。
 * 単体テストはテストファイルの先頭で、E2E は `page.addInitScript(installClickListenerProbe)` で入れる。
 * Playwright がブラウザへ渡すため、外側の識別子を一切参照しない。テスト・E2E 専用で本番から呼ばない。
 */
export function installClickListenerProbe(): void {
  const KEY = "__quietClickListeners";
  const TYPES = ["click", "dblclick", "auxclick", "mousedown", "mouseup", "pointerdown", "pointerup", "touchstart", "touchend"];
  type Entry = { type: string; listener: unknown; capture: boolean };
  const proto = EventTarget.prototype as EventTarget & { __quietClickProbe?: boolean };
  if (proto.__quietClickProbe) return;
  Object.defineProperty(proto, "__quietClickProbe", { value: true });
  // 元のメソッドは this を付けて呼び直す（descriptor から取り、束縛しないまま持つ）。
  type Method = (this: EventTarget, type: string, listener: unknown, options?: unknown) => void;
  const add = Object.getOwnPropertyDescriptor(EventTarget.prototype, "addEventListener")!.value as Method;
  const remove = Object.getOwnPropertyDescriptor(EventTarget.prototype, "removeEventListener")!.value as Method;
  const captureOf = (options: unknown) =>
    typeof options === "boolean" ? options : Boolean((options as { capture?: boolean } | undefined)?.capture);
  const listOf = (target: EventTarget, create: boolean): Entry[] | undefined => {
    const holder = target as unknown as Record<string, Entry[] | undefined>;
    if (!Object.prototype.hasOwnProperty.call(target, KEY) && create) {
      Object.defineProperty(target, KEY, { value: [], configurable: true });
    }
    return Object.prototype.hasOwnProperty.call(target, KEY) ? holder[KEY] : undefined;
  };
  proto.addEventListener = function (this: EventTarget, type: string, listener: unknown, options?: unknown) {
    if (listener && TYPES.includes(type) && typeof Element !== "undefined" && this instanceof Element) {
      const capture = captureOf(options);
      const list = listOf(this, true)!;
      if (!list.some((e) => e.type === type && e.listener === listener && e.capture === capture)) {
        list.push({ type, listener, capture });
      }
    }
    add.call(this, type, listener, options);
  } as typeof proto.addEventListener;
  proto.removeEventListener = function (this: EventTarget, type: string, listener: unknown, options?: unknown) {
    const list = listOf(this, false);
    if (list) {
      const capture = captureOf(options);
      const index = list.findIndex((e) => e.type === type && e.listener === listener && e.capture === capture);
      if (index >= 0) list.splice(index, 1);
    }
    remove.call(this, type, listener, options);
  } as typeof proto.removeEventListener;
}

export interface SettingsModalSnapshot {
  headerControls: AllowedSettingsControl[];
  navTabs: string[];
  section: SettingsSectionSnapshot;
  /** タイトルバー・ナビ・コンテンツの 3 区画の外にある操作部品。常に空でなければならない。 */
  strayControls: AllowedSettingsControl[];
}

export type QuietnessScanResult =
  | { mode: "normal"; controls: ControlDescriptor[] }
  | { mode: "settings"; snapshot: SettingsModalSnapshot };

/**
 * `root` の中で見えている操作要素を DOM 順に集める。
 *
 * Playwright の `locator.evaluate(scanQuietness, args)` でブラウザへ渡すため、
 * この関数は外側の識別子を一切参照しない（関数の中だけで完結させる。定数も `args` で受け取る）。
 *
 * 数え方の規則（PR #111 の独立レビュー指摘 1〜4 を受けて決めた）:
 * - 除外するのは `hidden`（jsdom のみ。実ブラウザは計算済みスタイルで判定）・`inert`・CSS の不可視だけ。
 *   `aria-hidden="true"` の中の操作要素は表示もクリックもできるので数え、ラベルに印を付けて必ず違反にする。
 * - セレクタに当たらない要素でも、クリック系のハンドラ（React の onClick 等・`onclick` 属性・プロパティ）を持てば数える。
 * - 対応するコントロールが見えていない `<label>`、summary の無い `<details>` も数える。
 * - 開いた Shadow DOM の中も、ホストの位置で数える。
 * - `.cm-content` の中は、本文由来の部品だけを除く。Live のウィジェットの根（`span.preview-body.live-widget`）と、
 *   その中で `renderMarkdown` が出しうる部品（リンク・タスクのチェックボックス・details / summary）のうち
 *   ハンドラを持たないもの、`input.live-task` だけ。ウィジェットの中にアプリが足したボタンは数える。
 * - 「ノート」区分の行は、ラベルが Markdown のファイル名のファイル行と、`args.noteFolderNames` にある
 *   フォルダ行だけを 1 項目にまとめる。
 *
 * PR #115 の独立レビューを受けて足した規則:
 * - クリック系のハンドラは label でも見る。React の捕捉フェーズ（`onClickCapture` など）と、
 *   `installClickListenerProbe` が記録した `addEventListener` のリスナーも数える。記録の仕組みが入っていなければ例外にする。
 * - 設定画面は dialog ではなく背景（`.settings-backdrop`）を起点に集め、dialog の外は印を付けて `strayControls` に入れる。
 * - 実ブラウザの `visibility` は要素自身の計算済みスタイルだけで判定する（子で `visible` に戻せるため）。
 */
export function scanQuietness(root: Element, args: QuietnessScanArgs): QuietnessScanResult {
  const { selector, checkLayout } = args;
  const CLICK_LISTENER_KEY = "__quietClickListeners";
  if (!(EventTarget.prototype as EventTarget & { __quietClickProbe?: boolean }).__quietClickProbe) {
    throw new Error(
      "installClickListenerProbe が入っていません。アプリより先に入れないと addEventListener のリスナーを数えられません（G-062）",
    );
  }
  const CLICK_PROPS = [
    "onClick",
    "onDoubleClick",
    "onAuxClick",
    "onMouseDown",
    "onMouseUp",
    "onPointerDown",
    "onPointerUp",
    "onTouchStart",
    "onTouchEnd",
  ].flatMap((name) => [name, `${name}Capture`]);
  const ROLE_KINDS = [
    "button",
    "tab",
    "switch",
    "textbox",
    "searchbox",
    "combobox",
    "menuitem",
    "menuitemcheckbox",
    "menuitemradio",
    "option",
    "treeitem",
    "gridcell",
    "link",
    "checkbox",
    "radio",
    "slider",
    "spinbutton",
    "scrollbar",
  ];

  const parentOf = (el: Element): Element | null => {
    if (el.parentElement) return el.parentElement;
    const rootNode = el.getRootNode() as Node & { host?: Element };
    return rootNode.host ?? null;
  };
  const closest = (el: Element, sel: string, stop?: Element): Element | null => {
    for (let cur: Element | null = el; cur; cur = parentOf(cur)) {
      if (cur.matches(sel)) return cur;
      if (cur === stop) return null;
    }
    return null;
  };
  const within = (el: Element, container: Element | null): boolean => {
    for (let cur: Element | null = el; cur; cur = parentOf(cur)) if (cur === container) return true;
    return false;
  };

  const isVisible = (el: Element): boolean => {
    if (closest(el, "[inert]")) return false;
    if (!checkLayout) {
      // jsdom は CSS を読まない。hidden 属性と、style 属性の display / visibility だけで判定する。
      // hidden は style の display で打ち消せ、visibility は子で visible に戻せる（PR #115 の独立レビュー指摘 4）。
      if (el.matches("input[type='hidden' i]")) return false;
      let visibility = "";
      for (let cur: Element | null = el; cur; cur = parentOf(cur)) {
        const inline = (cur as HTMLElement).style as CSSStyleDeclaration | undefined;
        const display = inline?.display ?? "";
        if (display === "none") return false;
        if (cur.hasAttribute("hidden") && display === "") return false;
        if (!visibility && inline?.visibility) visibility = inline.visibility;
      }
      if (visibility === "hidden" || visibility === "collapse") return false;
      // Write モードの preview-pane は CSS で display: none になる（jsdom では CSS が読まれないため明示除外）。
      const workspace = closest(el, "main.workspace");
      if (workspace?.getAttribute("data-mode") === "write" && closest(el, ".preview-pane")) return false;
      return true;
    }
    // visibility は継承され、子で visible に戻せる。要素自身の計算済みスタイルだけを見る。
    const own = getComputedStyle(el);
    if (own.visibility === "hidden" || own.visibility === "collapse") return false;
    for (let cur: Element | null = el; cur && cur !== document.documentElement; cur = parentOf(cur)) {
      const style = getComputedStyle(cur);
      if (style.display === "none") return false;
      const opacity = parseFloat(style.opacity);
      if (opacity === 0 && (cur !== el || style.pointerEvents === "none")) return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };

  const hasClickHandler = (el: Element): boolean => {
    if (el.hasAttribute("onclick")) return true;
    const keys = Object.keys(el);
    // React は描画先のルート要素に空の onclick を付ける（iOS Safari でクリックを拾うため）。ルートは操作要素ではない。
    const isReactRoot = keys.some((key) => key.startsWith("__reactContainer$"));
    if (!isReactRoot && typeof (el as HTMLElement).onclick === "function") return true;
    for (const key of keys) {
      if (!key.startsWith("__reactProps$")) continue;
      const props = (el as unknown as Record<string, Record<string, unknown> | null>)[key];
      if (props && CLICK_PROPS.some((name) => typeof props[name] === "function")) return true;
    }
    // ref やエフェクトで付けたリスナー（installClickListenerProbe の記録）。React のルートは全イベントを委譲で受けるので除く。
    const listeners = Object.prototype.hasOwnProperty.call(el, CLICK_LISTENER_KEY)
      ? (el as unknown as Record<string, unknown[]>)[CLICK_LISTENER_KEY]
      : undefined;
    if (!isReactRoot && Array.isArray(listeners) && listeners.length > 0) return true;
    return false;
  };

  const isTabbable = (el: Element): boolean => {
    const raw = el.getAttribute("tabindex");
    return raw !== null && Number(raw) >= 0;
  };

  /** 数える対象か。`label` は対応するコントロールが見えていないときだけ（見えていればそちらを数える）。 */
  const isControl = (el: Element): boolean => {
    const tag = el.tagName.toLowerCase();
    if (el.matches(selector) || isTabbable(el)) return true;
    if (tag === "label") {
      if (hasClickHandler(el)) return true;
      const control = (el as HTMLLabelElement).control;
      return control !== null && !isVisible(control);
    }
    if (tag === "details") return !Array.from(el.children).some((c) => c.tagName.toLowerCase() === "summary");
    return hasClickHandler(el);
  };

  const kindOf = (el: Element): ControlKind => {
    const role = el.getAttribute("role");
    if (role && ROLE_KINDS.includes(role)) return role as ControlKind;
    const tag = el.tagName.toLowerCase();
    if (tag === "button" || tag === "summary" || tag === "details") return "button";
    if (tag === "a" || tag === "area") return el.hasAttribute("href") ? "link" : "clickable";
    if (tag === "textarea") return "textbox";
    if (tag === "select") return "combobox";
    if (tag === "input") {
      const type = (el.getAttribute("type") ?? "text").toLowerCase();
      if (type === "radio") return "radio";
      if (type === "checkbox") return "checkbox";
      return "input";
    }
    if (tag === "label") return "label";
    if (tag === "iframe" || tag === "embed" || tag === "object") return "embed";
    if (tag === "video" || tag === "audio") return "media";
    const ce = el.getAttribute("contenteditable");
    if (ce !== null && ce.toLowerCase() !== "false") return "textbox";
    if (isTabbable(el)) return "focusable";
    return "clickable";
  };

  const labelOf = (el: Element): string => {
    let label = "";
    if (el.tagName.toLowerCase() === "input" && el.getAttribute("type") === "radio") {
      const name = el.getAttribute("name") ?? "";
      const value = el.getAttribute("value") ?? "";
      if (name && value) label = `${name}=${value}`;
    }
    if (!label) label = el.getAttribute("aria-label")?.trim() ?? "";
    if (!label) label = el.textContent?.replace(/\s+/g, " ").trim() ?? "";
    if (!label) label = el.getAttribute("title")?.trim() ?? "";
    if (!label) label = el.tagName.toLowerCase();
    // aria-hidden の中の操作要素は、見えて押せるのに支援技術から隠れる。許可一覧に載せられない印を付ける。
    if (closest(el, "[aria-hidden='true']")) label = `${label}（aria-hidden の中）`;
    return label;
  };

  const regionOf = (el: Element): ScreenRegion => {
    if (closest(el, "aside.sidebar")) return "sidebar";
    if (closest(el, "header.topbar")) return "topbar";
    if (closest(el, "main.workspace")) return "workspace";
    if (closest(el, "footer.statusbar")) return "statusbar";
    return "outside";
  };

  // DOM 順（開いた Shadow DOM はホストの直後）に要素を並べる。
  const ordered: Element[] = [];
  const walk = (node: ParentNode): void => {
    for (const child of Array.from(node.children)) {
      ordered.push(child);
      if (child.shadowRoot) walk(child.shadowRoot);
      walk(child);
    }
  };
  walk(root);
  const controls = ordered.filter((el) => isVisible(el) && isControl(el));

  if (args.mode === "settings") {
    // 走査の起点は背景（root）。dialog の外で背景の中にある部品も strayControls に入れる。
    const dialog = root.querySelector("[role='dialog']");
    if (!dialog) throw new Error("設定の dialog が背景の中に見つかりません（G-062）");
    const titlebar = root.querySelector(".settings-titlebar");
    const nav = root.querySelector(".settings-nav");
    const content = root.querySelector(".settings-content");
    const snapshot: SettingsModalSnapshot = {
      headerControls: [],
      navTabs: [],
      section: { labels: [], controls: [] },
      strayControls: [],
    };
    if (content) {
      for (const el of Array.from(content.querySelectorAll(".setting-label"))) {
        if (!isVisible(el)) continue;
        const text = el.textContent?.replace(/\s+/g, " ").trim();
        if (text) snapshot.section.labels.push(text);
      }
    }
    for (const el of controls) {
      const control = { kind: kindOf(el), label: labelOf(el) };
      if (within(el, titlebar)) snapshot.headerControls.push(control);
      else if (within(el, nav)) snapshot.navTabs.push(control.label);
      else if (within(el, content)) snapshot.section.controls.push(control);
      else if (within(el, dialog)) snapshot.strayControls.push(control);
      else snapshot.strayControls.push({ ...control, label: `${control.label}（dialog の外）` });
    }
    return { mode: "settings", snapshot };
  }

  const out: ControlDescriptor[] = [];
  for (const el of controls) {
    // 本文由来の部品（Markdown を描いたウィジェットの根と、その中で renderMarkdown が出しうる部品・タスクのチェックボックス）
    // だけを除く。Editor 本体と、アプリがウィジェットとして・ウィジェットの中に足した部品は数える。
    const cmContent = closest(el, ".cm-content");
    if (cmContent && cmContent !== el) {
      const parent = parentOf(el);
      const isWidgetRoot =
        el.matches("span.preview-body.live-widget") && !!parent && (parent === cmContent || parent.matches(".cm-line"));
      if (isWidgetRoot) continue;
      const widget = closest(el, ".live-widget", cmContent);
      if (
        widget &&
        widget !== el &&
        !hasClickHandler(el) &&
        !isTabbable(el) &&
        !el.hasAttribute("role") &&
        el.matches("a, input[type='checkbox'][data-task-line], details, summary")
      ) {
        continue;
      }
      if (el.matches("input.live-task[type='checkbox']") && el.getAttribute("aria-label") === "タスクの完了を切り替える") {
        continue;
      }
    }

    const region = regionOf(el);
    const tag = el.tagName.toLowerCase();

    const treeSection = region === "sidebar" ? closest(el, "nav.tree > section.tree-section") : null;
    const sectionHeading = treeSection
      ?.querySelector(":scope > .section-head > h2.section-label")
      ?.textContent?.trim();
    const treeLabel = el.querySelector(":scope > .tree-label")?.textContent?.trim() ?? "";

    // 展開サイドバーのノート一覧（動的データ行）。Markdown のファイル行と、開閉できるフォルダ行だけを 1 項目にまとめる。
    const isNoteRow =
      sectionHeading === "ノート" &&
      tag === "button" &&
      !el.hasAttribute("aria-haspopup") &&
      !closest(el, "[aria-hidden='true']") &&
      ((el.matches(".tree-row--file") && /\.(md|markdown)$/i.test(treeLabel)) ||
        (el.matches(".tree-row--folder[aria-expanded]") &&
          treeLabel !== "" &&
          (args.noteFolderNames ?? []).includes(treeLabel)));
    if (isNoteRow) {
      const prev = out[out.length - 1];
      if (!(prev && prev.region === "sidebar" && prev.kind === "data-rows" && prev.label === "ノート一覧")) {
        out.push({ region: "sidebar", kind: "data-rows", label: "ノート一覧" });
      }
      continue;
    }

    // 展開サイドバーの現在ワークスペース行（フォルダ名が動的）。
    if (
      sectionHeading === "ワークスペース" &&
      tag === "button" &&
      el.matches(".tree-row--file[aria-haspopup='menu']") &&
      !closest(el, "[aria-hidden='true']")
    ) {
      out.push({ region: "sidebar", kind: "button", label: "現在のワークスペース" });
      continue;
    }

    // ステータスバーの文字数／語数トグル（数値が文書長で動的）。
    if (
      region === "statusbar" &&
      el.matches("button.status-button") &&
      el.getAttribute("title") === "文字数と語数を切り替える" &&
      !closest(el, "[aria-hidden='true']")
    ) {
      out.push({ region: "statusbar", kind: "button", label: "文字数・語数切替" });
      continue;
    }

    out.push({ region, kind: kindOf(el), label: labelOf(el) });
  }
  return { mode: "normal", controls: out };
}

/** ふだんの画面で見えている全操作要素を DOM 順に収集する（jsdom 用の入口。規則は `scanQuietness`）。 */
export function collectNormalScreenControls(
  root: Element,
  options: { checkLayout: boolean; noteFolderNames?: readonly string[] },
): ControlDescriptor[] {
  const result = scanQuietness(root, {
    mode: "normal",
    checkLayout: options.checkLayout,
    selector: INTERACTIVE_SELECTOR,
    noteFolderNames: options.noteFolderNames,
  });
  return result.mode === "normal" ? result.controls : [];
}

/** 設定モーダルの 3 区画（タイトルバー・ナビ・コンテンツ）と、その外（背景の中を含む）の操作部品を収集する。 */
export function collectSettingsModalSnapshot(
  backdrop: Element,
  options: { checkLayout: boolean },
): SettingsModalSnapshot {
  const result = scanQuietness(backdrop, { mode: "settings", checkLayout: options.checkLayout, selector: INTERACTIVE_SELECTOR });
  if (result.mode !== "settings") throw new Error("unreachable");
  return result.snapshot;
}
