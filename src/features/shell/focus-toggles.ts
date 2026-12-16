/**
 * フォーカスモード・タイプライターモード・集中表示（ADR-034）の切り替え。
 *
 * コマンドパレット・ショートカット・設定画面で同じ名前とキー表記を使う。
 * キーの割り当ての正は `shortcuts.ts`（ここは表記だけ）。
 */

import type { AppSettings } from "@/services/settings-service";

export type FocusToggle = "focusMode" | "typewriterMode" | "zenMode";

export const FOCUS_TOGGLES: Record<FocusToggle, { label: string; shortcut: string }> = {
  focusMode: { label: "フォーカスモード", shortcut: "F8" },
  typewriterMode: { label: "タイプライターモード", shortcut: "F9" },
  zenMode: { label: "集中表示", shortcut: "Ctrl+Shift+." },
};

/**
 * Ctrl+B（サイドバーの表示切替）で変える設定。
 *
 * 集中表示中はサイドバーが隠れているので、開閉の状態だけ変えても画面は変わらない。
 * そのときは集中表示を解き、保存状態が折りたたみでもサイドバーを一覧まで開いて保存する
 * （レールだけが戻ると、押した意味が伝わらない）。
 * 集中表示の他の解除（パレット・Ctrl+Shift+.・設定）は sidebarCollapsed をそのまま戻す。
 */
export function sidebarToggle(
  settings: Pick<AppSettings, "zenMode" | "sidebarCollapsed">,
): Partial<AppSettings> {
  if (settings.zenMode) return { zenMode: false, sidebarCollapsed: false };
  return { sidebarCollapsed: !settings.sidebarCollapsed };
}
