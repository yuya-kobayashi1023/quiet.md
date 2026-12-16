import { describe, expect, it } from "vitest";
import { sidebarToggle } from "./focus-toggles";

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
