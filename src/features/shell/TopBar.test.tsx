// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { StatusBar, TopBar } from "./TopBar";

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

it("StatusBar は一時インジケータが渡されたときだけ端に静かな文字を描画し、通常時は何も足さない（ADR-036）", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const parent = document.body.appendChild(document.createElement("div"));
  const root = createRoot(parent);
  try {
    act(() =>
      root.render(
        <StatusBar
          line={1}
          column={1}
          count={10}
          countMode="characters"
          lineEnding="lf"
          tabWidth={2}
          cue={null}
          onToggleCountMode={vi.fn()}
        />,
      ),
    );
    expect(parent.querySelector(".status-cue")).toBeNull();

    act(() =>
      root.render(
        <StatusBar
          line={1}
          column={1}
          count={10}
          countMode="characters"
          lineEnding="lf"
          tabWidth={2}
          cue={[1, "フォーカスモード オン"]}
          onToggleCountMode={vi.fn()}
        />,
      ),
    );
    const cue = parent.querySelector<HTMLElement>(".status-cue");
    expect(cue?.textContent).toBe("フォーカスモード オン");
    expect(cue?.getAttribute("aria-hidden")).toBe("true");

    // 集中表示で Status bar が隠れるときは TopBar 側に同じ一時インジケータを出せる。
    act(() =>
      root.render(
        <TopBar
          breadcrumb={["notes", "文書.md"]}
          dirty={false}
          editMode="live"
          viewMode="read"
          tocOpen={false}
          cue={[2, "タイプライターモード オン"]}
          onEditMode={vi.fn()}
          onViewMode={vi.fn()}
          onToggleToc={vi.fn()}
          onOpenPalette={vi.fn()}
          onMore={vi.fn()}
        />,
      ),
    );
    const topCue = parent.querySelector<HTMLElement>(".topbar .status-cue");
    expect(topCue?.textContent).toBe("タイプライターモード オン");
    expect(topCue?.getAttribute("aria-hidden")).toBe("true");
  } finally {
    act(() => root.unmount());
    parent.remove();
    vi.unstubAllGlobals();
  }
});
