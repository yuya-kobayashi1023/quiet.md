// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { TopBar } from "./TopBar";

it("Live の選択メニューをキーボード操作でき、Split / Read も直接選べる", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const parent = document.body.appendChild(document.createElement("div"));
  const root = createRoot(parent);
  const onEditMode = vi.fn();
  const onViewMode = vi.fn();
  // 編集方式の選択（EditChoices）は遅延読み込み。読み込みを待ってから React に描き直させる。
  const settleLazy = () =>
    act(async () => {
      await import("./EditChoices");
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  const key = (key: string) =>
    act(() => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    });
  try {
    act(() =>
      root.render(
        <TopBar
          breadcrumb={["notes", "文書.md"]}
          dirty
          editMode="live"
          viewMode="write"
          tocOpen={false}
          onEditMode={onEditMode}
          onViewMode={onViewMode}
          onToggleToc={vi.fn()}
          onOpenPalette={vi.fn()}
          onMore={vi.fn()}
        />,
      ),
    );
    const [live, split, read] = parent.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    expect(live!.textContent).toBe("Live");
    live!.focus();
    key("ArrowDown");
    // 先読み前に開いても、読み込めたら選択中の方式へフォーカスが移る。
    await settleLazy();
    expect(document.activeElement?.textContent).toContain("ライブ編集");
    key("ArrowDown");
    expect(document.activeElement?.textContent).toContain("ソース編集");
    key("Escape");
    expect(document.activeElement).toBe(live);
    expect(onEditMode).not.toHaveBeenCalled();
    act(() => live!.click());
    await settleLazy();
    act(() => parent.querySelector<HTMLButtonElement>("button[aria-pressed=false]")!.click());
    expect(onEditMode).toHaveBeenCalledWith("source");
    expect(live!.getAttribute("aria-expanded")).toBe("false");
    act(() => split!.click());
    act(() => read!.click());
    expect(onViewMode.mock.calls).toEqual([["split"], ["read"]]);
  } finally {
    act(() => root.unmount());
    parent.remove();
    vi.unstubAllGlobals();
  }
});
