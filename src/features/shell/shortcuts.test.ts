import { describe, expect, it } from "vitest";
import { resolveShortcut, type ShortcutKey } from "./shortcuts";

function press(key: string, extra: Partial<ShortcutKey> = {}): ShortcutKey {
  return {
    key,
    ctrlKey: true,
    metaKey: false,
    shiftKey: false,
    repeat: false,
    isComposing: false,
    ...extra,
  };
}

describe("resolveShortcut", () => {
  it("Ctrl と組み合わせたキーを操作へ対応させる", () => {
    const cases: [ShortcutKey, string][] = [
      [press("n"), "new-note"],
      [press("s"), "save"],
      [press("b"), "toggle-sidebar"],
      [press("k"), "palette"],
      [press("p"), "palette"],
      [press("f"), "find"],
      [press("F", { shiftKey: true }), "search-all"],
      [press("o"), "open-file"],
      [press(","), "settings"],
      [press("1"), "view-write"],
      [press("2"), "view-split"],
      [press("3"), "view-read"],
    ];
    for (const [key, shortcut] of cases) {
      expect(resolveShortcut(key)).toEqual({ shortcut, run: true });
    }
  });

  it("macOS の Cmd も Ctrl と同じに扱う", () => {
    expect(resolveShortcut(press("n", { ctrlKey: false, metaKey: true }))).toEqual({
      shortcut: "new-note",
      run: true,
    });
  });

  it("修飾キーが無ければ対象外", () => {
    expect(resolveShortcut(press("n", { ctrlKey: false }))).toBeNull();
  });

  it("Ctrl+Shift+P はパレットにしない", () => {
    expect(resolveShortcut(press("P", { shiftKey: true }))).toBeNull();
  });

  it("押しっぱなしのキーリピートでは実行しない", () => {
    // Ctrl+N を押し続けると、新規ノートが連続して作られていた。
    expect(resolveShortcut(press("n", { repeat: true }))).toEqual({
      shortcut: "new-note",
      run: false,
    });
  });

  it("IME の変換中は実行しない", () => {
    expect(resolveShortcut(press("n", { isComposing: true }))).toEqual({
      shortcut: "new-note",
      run: false,
    });
  });
});

describe("フォーカス・タイプライター・集中表示のキー（ADR-034 / AC-Q-3 / AC-Q-9）", () => {
  const fkey = (key: string, extra: Partial<ShortcutKey> = {}) => press(key, { ctrlKey: false, ...extra });

  it("F8 / F9 / Ctrl+Shift+. を切り替えへ対応させる", () => {
    expect(resolveShortcut(fkey("F8"))).toEqual({ shortcut: "toggle-focus", run: true });
    expect(resolveShortcut(fkey("F9"))).toEqual({ shortcut: "toggle-typewriter", run: true });
    // Shift 付きの . は US / JIS 配列とも `>` になる。
    expect(resolveShortcut(press(">", { shiftKey: true }))).toEqual({ shortcut: "toggle-zen", run: true });
    expect(resolveShortcut(press(".", { shiftKey: true }))).toEqual({ shortcut: "toggle-zen", run: true });
    expect(resolveShortcut(press("?", { shiftKey: true, code: "Period" }))).toEqual({
      shortcut: "toggle-zen",
      run: true,
    });
  });

  it("修飾キー付きの F8 / F9、Shift なしの Ctrl+. は対象外", () => {
    expect(resolveShortcut(fkey("F8", { ctrlKey: true }))).toBeNull();
    expect(resolveShortcut(fkey("F9", { shiftKey: true }))).toBeNull();
    expect(resolveShortcut(fkey("F8", { altKey: true }))).toBeNull();
    expect(resolveShortcut(press("."))).toBeNull();
  });

  /*
   * Microsoft IME では変換中の F8 が半角カナ、F9 が全角英数への変換キー。
   * null（＝ App は preventDefault もしない）を返し、IME へそのまま渡ることを固定する。
   */
  it.each([
    ["isComposing", { isComposing: true }, {}],
    ["keyCode 229", { keyCode: 229 }, {}],
    ["Editor の view.composing", {}, { composing: true }],
  ] as const)("IME の変換中（%s）の F8 / F9 は一切拾わない", (_name, event, context) => {
    expect(resolveShortcut(fkey("F8", event), context)).toBeNull();
    expect(resolveShortcut(fkey("F9", event), context)).toBeNull();
  });

  it.each([
    ["isComposing", { isComposing: true }, {}],
    ["keyCode 229", { keyCode: 229 }, {}],
    ["Editor の compositionStarted", {}, { composing: true }],
  ] as const)("IME の変換中（%s）の Enter は一切拾わない（preventDefault もしない）", (_name, event, context) => {
    expect(resolveShortcut(fkey("Enter", event), context)).toBeNull();
    expect(resolveShortcut(press("Enter", event), context)).toBeNull();
  });

  it("キーリピートでは切り替えを連打しない", () => {
    expect(resolveShortcut(fkey("F8", { repeat: true }))).toEqual({ shortcut: "toggle-focus", run: false });
  });

  /*
   * 衝突の確認（ADR-034 §4）。新しいキーが、次のどれとも重ならないことを固定する。
   * - アプリ: このファイルの既存のショートカット
   * - CodeMirror: extensions.ts で入れている defaultKeymap / historyKeymap / Mod-d / Mod-Shift-l
   *   （Mod-Enter、Shift-Mod-k、Shift-Mod-\、Mod-/、Mod-[ / Mod-]、Mod-i、Mod-u、Mod-y など）
   * - WebView2 / Chromium の既定キー: F3 / Shift+F3（次を検索）、F5 / Ctrl+R（再読込）、F7（キャレットブラウズ）、
   *   F10（メニュー）、F11（全画面）、F12 / Ctrl+Shift+I / Ctrl+Shift+J（開発者ツール）
   * - Windows / IME: Ctrl+Shift（入力言語の切替）、Ctrl+Space、F6〜F10（IME の変換中の変換キー。F8 / F9 は変換中は拾わない）
   */
  it("新しいキーは既存のショートカットと重ならない", () => {
    const shortcutOf = (key: ShortcutKey) => resolveShortcut(key)?.shortcut ?? null;
    const reserved: [string, ShortcutKey][] = [
      ["Ctrl+Enter（CodeMirror insertBlankLine）", press("Enter")],
      ["Ctrl+Shift+Enter", press("Enter", { shiftKey: true })],
      ["Ctrl+Shift+K（CodeMirror deleteLine）", press("K", { shiftKey: true })],
      ["Ctrl+Shift+L（CodeMirror selectSelectionMatches）", press("L", { shiftKey: true })],
      ["Ctrl+Shift+\\（CodeMirror cursorMatchingBracket）", press("|", { shiftKey: true })],
      ["Ctrl+/（CodeMirror toggleComment）", press("/")],
      ["Ctrl+.", press(".")],
      ["Ctrl+Shift+I（開発者ツール）", press("I", { shiftKey: true })],
      ["Ctrl+Shift+J（開発者ツール）", press("J", { shiftKey: true })],
      ["Ctrl+Shift+Z（やり直し）", press("Z", { shiftKey: true })],
      ["Ctrl+Shift+N（新しいウィンドウ・予約）", press("N", { shiftKey: true })],
      ["Ctrl+Shift+P（予約）", press("P", { shiftKey: true })],
      ["Ctrl+R（再読込）", press("r")],
      ["F3（次を検索）", fkey("F3")],
      ["F5（再読込）", fkey("F5")],
      ["F6", fkey("F6")],
      ["F7（キャレットブラウズ）", fkey("F7")],
      ["F10（メニュー）", fkey("F10")],
      ["F11（全画面）", fkey("F11")],
      ["F12（開発者ツール）", fkey("F12")],
      ["Ctrl+Space（IME）", press(" ")],
    ];
    for (const [name, key] of reserved) {
      const got = shortcutOf(key);
      expect(
        got === "toggle-focus" || got === "toggle-typewriter" || got === "toggle-zen",
        name,
      ).toBe(false);
    }

    // 既存のショートカットの割り当ては変わらない。
    const existing: [ShortcutKey, string][] = [
      [press("b"), "toggle-sidebar"],
      [press("F", { shiftKey: true }), "search-all"],
      [press(","), "settings"],
    ];
    for (const [key, shortcut] of existing) expect(shortcutOf(key)).toBe(shortcut);
  });
});
