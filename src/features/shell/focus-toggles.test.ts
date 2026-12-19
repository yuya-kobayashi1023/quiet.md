import { describe, expect, it } from "vitest";
import { focusToggleFeedback, sidebarToggle } from "./focus-toggles";

describe("集中表示中の Ctrl+B（ADR-034 / AC-Q-11）", () => {
  it("集中表示中は集中表示を解き、保存状態が折りたたみでもサイドバーを一覧まで開く", () => {
    expect(sidebarToggle({ zenMode: true, sidebarCollapsed: true })).toEqual({
      zenMode: false,
      sidebarCollapsed: false,
    });
    expect(sidebarToggle({ zenMode: true, sidebarCollapsed: false })).toEqual({
      zenMode: false,
      sidebarCollapsed: false,
    });
  });

  it("集中表示でなければ、これまでどおり開閉だけを切り替える", () => {
    expect(sidebarToggle({ zenMode: false, sidebarCollapsed: true })).toEqual({ sidebarCollapsed: false });
    expect(sidebarToggle({ zenMode: false, sidebarCollapsed: false })).toEqual({ sidebarCollapsed: true });
  });
});

describe("フォーカス・タイプライター・集中表示の静かな通知（ADR-036 方針 2）", () => {
  it("Write / Split でノートを開いているときは本文側の変化だけで伝え、Status bar 端の文字列は出さない", () => {
    expect(focusToggleFeedback("focusMode", true, "write", true)).toEqual([
      "フォーカスモードをオンにしました",
    ]);
    expect(focusToggleFeedback("focusMode", false, "split", true)).toEqual([
      "フォーカスモードをオフにしました",
    ]);
    expect(focusToggleFeedback("zenMode", true, "write", true)).toEqual([
      "集中表示をオンにしました",
    ]);
  });

  it("タイプライターモードは次の入力まで本文が動かないので、Write / Split でも短い文字を返す（#107）", () => {
    expect(focusToggleFeedback("typewriterMode", true, "write", true)).toEqual([
      "タイプライターモードをオンにしました",
      "タイプライターモード オン",
    ]);
    expect(focusToggleFeedback("typewriterMode", false, "split", true)).toEqual([
      "タイプライターモードをオフにしました",
      "タイプライターモード オフ",
    ]);
  });

  it("Read モードやノート未選択で本文の見た目が変わらないときは Status bar 端の短い文字を返す", () => {
    expect(focusToggleFeedback("focusMode", true, "read", true)).toEqual([
      "フォーカスモードをオンにしました",
      "フォーカスモード オン",
    ]);
    expect(focusToggleFeedback("typewriterMode", false, "read", true)).toEqual([
      "タイプライターモードをオフにしました",
      "タイプライターモード オフ",
    ]);
    expect(focusToggleFeedback("focusMode", true, "write", false)).toEqual([
      "フォーカスモードをオンにしました",
      "フォーカスモード オン",
    ]);
    // 集中表示は Read やノート未選択でもサイドバー・ステータスバーの表示が即座に変わるため不要。
    expect(focusToggleFeedback("zenMode", true, "read", true)).toEqual([
      "集中表示をオンにしました",
    ]);
  });
});
