/**
 * Settings service。
 *
 * Frontend で LocalStorage へバラバラに保存せず、ここへ集約する
 * （interfaces.md §10）。
 */

import * as native from "@/services/native-bridge";
import { pushRecent, removeRecent, type RecentFile } from "@/domain/document/recents";
import {
  positionOf,
  rememberPosition,
  type CursorPosition,
  type RememberedPosition,
} from "@/domain/document/positions";
import {
  pushWorkspace,
  removeWorkspace,
  type WorkspaceEntry,
} from "@/domain/document/workspaces";
import { Store } from "@/services/store";

export type ThemePreference = "system" | "light" | "dark";
export const PALETTES = [
  { id: "mist", name: "Mist" },
  { id: "ocean", name: "Ocean" },
  { id: "iris", name: "Iris" },
  { id: "sakura", name: "Sakura" },
  { id: "amber", name: "Amber" },
  { id: "clay", name: "Clay" },
  { id: "olive", name: "Olive" },
  { id: "graphite", name: "Graphite" },
] as const;
export type ColorPalette = (typeof PALETTES)[number]["id"];
export type PreviewTypeface = "serif" | "sans";
export type ViewMode = "write" | "split" | "read";
export type EditMode = "live" | "source";

export interface AppSettings {
  /* General */
  autosave: boolean;
  openLastNoteOnLaunch: boolean;
  defaultLocation: string | null;
  lastWorkspace: string | null;

  /* Editor */
  fontSize: number;
  lineWrap: boolean;
  spellCheck: boolean;
  tabWidth: 2 | 4;
  /** ADR-012: Split で Editor と Preview のスクロールを合わせるか。 */
  syncScroll: boolean;
  /** ADR-022: 全角の英数字と記号を IME 確定時に半角へ直すか。 */
  halfWidthAscii: boolean;
  /** ADR-022: 区切り記号（： ； ， ． ～）も半角にするか。halfWidthAscii が false なら効かない。 */
  halfWidthSeparators: boolean;
  /** ADR-034: 執筆中の段落以外を薄く表示する。Write と Split の編集面で効く。 */
  focusMode: boolean;
  /** ADR-034: 入力中の行を編集ペインの縦中央付近に保つ。Write と Split の編集面で効く。 */
  typewriterMode: boolean;
  /** ADR-034: サイドバー（レールも）とステータスバーをまとめて隠す。sidebarCollapsed は書き換えない。 */
  zenMode: boolean;

  /* Appearance */
  theme: ThemePreference;
  palette: ColorPalette;
  previewTypeface: PreviewTypeface;
  compactSidebar: boolean;
  /** ADR-019: Sidebar のファイル行に作成日時を添えるか。 */
  showCreatedAt: boolean;

  /* UI 状態（設定画面には出さない） */
  sidebarCollapsed: boolean;
  viewMode: ViewMode;
  editMode: EditMode;
  /** U-030: 既定は文字数。 */
  countMode: "characters" | "words";
  /** ADR-011: Search All で Archive も探すか。既定は探す。 */
  searchIncludeArchived: boolean;

  /* Recent（ADR-013） */
  /** Workspace 外で開いたファイルの履歴。新しい順。上限は RECENT_LIMIT。 */
  recentFiles: RecentFile[];

  /* カーソル位置（設定画面には出さない） */
  /** ノートごとに最後にいた位置。新しい順。上限は POSITION_LIMIT。 */
  cursorPositions: RememberedPosition[];

  /* Workspace 履歴（ADR-016） */
  /** 過去に開いた Workspace。新しい順。上限は WORKSPACE_LIMIT。 */
  workspaces: WorkspaceEntry[];
}

export const DEFAULT_SETTINGS: AppSettings = {
  autosave: true,
  openLastNoteOnLaunch: true,
  defaultLocation: null,
  lastWorkspace: null,

  fontSize: 14,
  lineWrap: true,
  spellCheck: false,
  tabWidth: 2,
  syncScroll: true,
  halfWidthAscii: true,
  halfWidthSeparators: false,
  focusMode: false,
  typewriterMode: false,
  zenMode: false,

  theme: "system",
  palette: "mist",
  previewTypeface: "serif",
  compactSidebar: false,
  showCreatedAt: false,

  sidebarCollapsed: true,
  viewMode: "write",
  editMode: "live",
  countMode: "characters",
  searchIncludeArchived: true,

  recentFiles: [],

  cursorPositions: [],

  workspaces: [],
};

export class SettingsService {
  readonly store = new Store<AppSettings>(DEFAULT_SETTINGS);
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private mediaQuery: MediaQueryList | null = null;

  async load(): Promise<void> {
    try {
      const raw = await native.loadAppSettings();
      if (raw && typeof raw === "object") {
        const settings = { ...DEFAULT_SETTINGS, ...(raw as Partial<AppSettings>) };
        if (!PALETTES.some(({ id }) => id === settings.palette)) settings.palette = DEFAULT_SETTINGS.palette;
        if (!["system", "light", "dark"].includes(settings.theme)) settings.theme = DEFAULT_SETTINGS.theme;
        this.store.set(settings);
      }
    } catch {
      // 設定が読めなくてもアプリは起動する。既定値で続行する。
    }
    this.applyTheme();
    this.watchSystemTheme();
  }

  get(): AppSettings {
    return this.store.get();
  }

  update(patch: Partial<AppSettings>): void {
    this.store.set((prev) => ({ ...prev, ...patch }));
    if (patch.theme !== undefined || patch.palette !== undefined) this.applyTheme();
    this.persistSoon();
  }

  /* ---------------------------------------------------------------- *
   * Recent（ADR-013）
   * ---------------------------------------------------------------- */

  /** Workspace 外で開いたファイルを履歴の先頭へ積む。 */
  rememberRecent(path: string): void {
    this.update({ recentFiles: pushRecent(this.get().recentFiles, path, Date.now()) });
  }

  /** 開けなくなったファイルを履歴から外す。 */
  forgetRecent(path: string): void {
    this.update({ recentFiles: removeRecent(this.get().recentFiles, path) });
  }

  /* ---------------------------------------------------------------- *
   * カーソル位置
   * ---------------------------------------------------------------- */

  /**
   * ノートを離れるときの位置を記録する。
   *
   * 同じ位置なら書かない。開き直して復元した直後に blur しても、
   * 設定ファイルを書き直さずに済む。
   */
  rememberPosition(path: string, position: CursorPosition): void {
    const current = positionOf(this.get().cursorPositions, path);
    if (current && current.line === position.line && current.column === position.column) return;
    this.update({
      cursorPositions: rememberPosition(this.get().cursorPositions, path, position, Date.now()),
    });
  }

  /** 記録した位置。開いたことがなければ null。 */
  positionOf(path: string): CursorPosition | null {
    return positionOf(this.get().cursorPositions, path);
  }

  /** 保留中の書き込みがあれば今すぐ走らせる。Window を閉じるときに呼ぶ。 */
  async flush(): Promise<void> {
    if (!this.saveTimer) return;
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    await native.saveAppSettings(this.store.get()).catch(() => {});
  }

  /* ---------------------------------------------------------------- *
   * Workspace 履歴（ADR-016）
   * ---------------------------------------------------------------- */

  /** 開いた Workspace を履歴の先頭へ積む。 */
  rememberWorkspace(path: string): void {
    this.update({ workspaces: pushWorkspace(this.get().workspaces, path, Date.now()) });
  }

  /** 開けなくなった Workspace を履歴から外す。 */
  forgetWorkspace(path: string): void {
    this.update({ workspaces: removeWorkspace(this.get().workspaces, path) });
  }

  private persistSoon(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => void this.flush(), 250);
  }

  /* ---------------------------------------------------------------- *
   * Theme（ADR-004 / U-019）
   * ---------------------------------------------------------------- */

  private resolvedTheme(): "light" | "dark" {
    const { theme } = this.store.get();
    if (theme === "light" || theme === "dark") return theme;
    if (typeof window === "undefined" || !window.matchMedia) return "light";
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }

  applyTheme(): void {
    if (typeof document === "undefined") return;
    document.documentElement.dataset.theme = this.resolvedTheme();
    document.documentElement.dataset.palette = this.get().palette;
  }

  /** System 選択時に OS の変更へ追従する（AC-H）。 */
  private watchSystemTheme(): void {
    if (typeof window === "undefined" || !window.matchMedia || this.mediaQuery) return;
    this.mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
    this.mediaQuery.addEventListener("change", () => {
      if (this.store.get().theme === "system") this.applyTheme();
    });
  }
}

export const settingsService = new SettingsService();
