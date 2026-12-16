/**
 * アプリ全体のショートカット（U-029、`ui/desktop-ux.md`）。
 *
 * キー入力から操作への対応だけを持ち、実行は App が行う。
 *
 * 新しいキーを足すときは `shortcuts.test.ts` の「既存のキーと重ならない」に、
 * 衝突させてはならないキー（CodeMirror の keymap・WebView2 の既定キー・IME のキー）を足すこと。
 */

import { isComposingEvent } from "@/ui/ime";

export type Shortcut =
  | "save"
  | "toggle-sidebar"
  | "palette"
  | "find"
  | "search-all"
  | "new-note"
  | "open-file"
  | "settings"
  | "view-write"
  | "view-split"
  | "view-read"
  | "toggle-focus"
  | "toggle-typewriter"
  | "toggle-zen";

export type ShortcutKey = Pick<
  KeyboardEvent,
  "key" | "ctrlKey" | "metaKey" | "shiftKey" | "repeat" | "isComposing"
> &
  Partial<Pick<KeyboardEvent, "altKey" | "keyCode" | "code">>;

export interface ResolvedShortcut {
  shortcut: Shortcut;
  /**
   * false のときは実行しない。キーリピートと IME の変換中が該当する。
   * 押しっぱなしで Ctrl+N が新規ノートを量産しないよう、最初の 1 回だけを拾う。
   * 実行しない場合も、ブラウザ既定の動作（Ctrl+N の新規ウィンドウなど）へは流さない。
   */
  run: boolean;
}

export interface ShortcutContext {
  /** Editor が IME の変換中か（CodeMirror の `view.composing`）。キーイベントに印が無くても変換中とみなす。 */
  composing?: boolean;
}

export function resolveShortcut(
  e: ShortcutKey,
  context: ShortcutContext = {},
): ResolvedShortcut | null {
  const functionKey = functionKeyFor(e, context);
  if (functionKey) return { shortcut: functionKey, run: !e.repeat };
  const shortcut = shortcutFor(e);
  if (!shortcut) return null;
  return { shortcut, run: !e.repeat && !e.isComposing };
}

/**
 * 修飾キーなしの F8 / F9（ADR-034）。
 *
 * Microsoft IME では変換中の F8 が半角カナ、F9 が全角英数への変換キー。
 * **変換中は一切拾わない**（null を返し、App は preventDefault もしない）。
 * `isComposing` と `keyCode 229` のどちらかでも変換中とみなす（ui/ime.ts）。
 */
function functionKeyFor(e: ShortcutKey, context: ShortcutContext): Shortcut | null {
  if (context.composing || isComposingEvent(e)) return null;
  if (e.key !== "F8" && e.key !== "F9") return null;
  if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return null;
  return e.key === "F8" ? "toggle-focus" : "toggle-typewriter";
}

function shortcutFor(e: ShortcutKey): Shortcut | null {
  if (!(e.ctrlKey || e.metaKey)) return null;

  // Ctrl+Shift+.（ADR-034）。Shift 付きの . は US / JIS 配列とも `>` になる。
  if (e.shiftKey && !e.altKey && (e.key === "." || e.key === ">" || e.code === "Period")) {
    return "toggle-zen";
  }

  switch (e.key.toLowerCase()) {
    case "s":
      return "save";
    case "b":
      return "toggle-sidebar";
    case "k":
      return "palette";
    case "p":
      return e.shiftKey ? null : "palette";
    case "f":
      // Shift 付きは Workspace 全体（ADR-011）、無しは現在の文書（U-025）。
      return e.shiftKey ? "search-all" : "find";
    case "n":
      return "new-note";
    case "o":
      return "open-file";
    case ",":
      return "settings";
    case "1":
      return "view-write";
    case "2":
      return "view-split";
    case "3":
      return "view-read";
    default:
      return null;
  }
}
