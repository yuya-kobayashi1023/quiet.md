// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as native from "@/services/native-bridge";
import { DEFAULT_SETTINGS, settingsService } from "@/services/settings-service";
import { SettingsModal } from "./SettingsModal";

vi.mock("@/services/native-bridge", () => ({
  contextMenuStatus: vi.fn(async () => ({ supported: false, enabled: false })),
  setContextMenu: vi.fn(async (enabled: boolean) => ({ supported: true, enabled })),
  loadAppSettings: vi.fn(async () => null),
  saveAppSettings: vi.fn(async () => {}),
}));

function key(keyName: string, init: KeyboardEventInit = {}) {
  act(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: keyName, bubbles: true, ...init }));
  });
}

describe("SettingsModal（AC-I / AC-M-3）", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    settingsService.store.set({ ...DEFAULT_SETTINGS });
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    vi.useRealTimers();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  function mountWithOpener() {
    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" data-testid="opener" onClick={() => setOpen(true)}>
            設定
          </button>
          {open ? <SettingsModal onClose={() => setOpen(false)} /> : null}
        </>
      );
    }
    act(() => root.render(<Harness />));
    const opener = host.querySelector<HTMLButtonElement>('[data-testid="opener"]')!;
    return {
      opener,
      open: async () => {
        await act(async () => {
          opener.focus();
          opener.click();
        });
      },
    };
  }

  it("AC-I-3: 一般 / エディタ / 外観 の 3 セクションを切り替えられる", async () => {
    const { open } = mountWithOpener();
    await open();

    const navButtons = [...host.querySelectorAll<HTMLButtonElement>(".settings-nav button")];
    expect(navButtons.map((b) => b.textContent)).toEqual(["一般", "エディタ", "外観"]);
    expect(host.querySelector(".settings-heading")?.textContent).toBe("一般");

    await act(async () => navButtons[1]!.click());
    expect(host.querySelector(".settings-heading")?.textContent).toBe("エディタ");

    await act(async () => navButtons[2]!.click());
    expect(host.querySelector(".settings-heading")?.textContent).toBe("外観");
  });

  it("AC-I-4 AC-I-6 AC-I-7 AC-I-8: 完了・Esc・Backdrop で閉じ、開いた操作元へ focus を戻す", async () => {
    const { opener, open } = mountWithOpener();

    // 完了ボタンで閉じる
    await open();
    const done = host.querySelector<HTMLButtonElement>(".settings-done")!;
    expect(document.activeElement).toBe(done);
    await act(async () => done.click());
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(opener);

    // Esc で閉じる
    await open();
    expect(host.querySelector('[role="dialog"]')).not.toBeNull();
    key("Escape");
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(opener);

    // Backdrop の mousedown で閉じる（パネル内では閉じない）
    await open();
    const panel = host.querySelector<HTMLElement>(".settings-panel")!;
    await act(async () => {
      panel.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    });
    expect(host.querySelector('[role="dialog"]')).not.toBeNull();

    const backdrop = host.querySelector<HTMLElement>(".settings-backdrop")!;
    const backdropDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    await act(async () => {
      backdrop.dispatchEvent(backdropDown);
    });
    expect(backdropDown.defaultPrevented).toBe(true);
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("AC-M-3 AC-I-8: Tab / Shift+Tab で Modal 内に focus を閉じ込め、disabled 要素を飛ばす", async () => {
    const { open } = mountWithOpener();
    await open();

    const done = host.querySelector<HTMLButtonElement>(".settings-done")!;
    const lastGeneral = host.querySelector<HTMLButtonElement>(
      'button[aria-label="起動時に前回のノートを開く"]',
    )!;

    // 先頭から Shift+Tab で末尾へ
    expect(document.activeElement).toBe(done);
    key("Tab", { shiftKey: true });
    expect(document.activeElement).toBe(lastGeneral);

    // 末尾から Tab で先頭へ
    key("Tab");
    expect(document.activeElement).toBe(done);

    // エディタタブで末尾のスイッチを disabled にする
    const editorNav = [...host.querySelectorAll<HTMLButtonElement>(".settings-nav button")][1]!;
    await act(async () => editorNav.click());
    const halfWidthAscii = host.querySelector<HTMLButtonElement>(
      'button[aria-label="全角の英数字と記号を半角にする"]',
    )!;
    const halfWidthSep = host.querySelector<HTMLButtonElement>(
      'button[aria-label="区切り記号も半角にする"]',
    )!;
    await act(async () => halfWidthAscii.click());
    expect(halfWidthSep.disabled).toBe(true);

    // 有効な末尾から Tab で先頭へ折り返す
    halfWidthAscii.focus();
    key("Tab");
    expect(document.activeElement).toBe(done);

    // 先頭から Shift+Tab で有効な末尾（disabled ではない要素）へ折り返す
    key("Tab", { shiftKey: true });
    expect(document.activeElement).toBe(halfWidthAscii);
  });

  it("AC-I-5: 親が再描画されてもカラーテーマ変更後の focus が見本に残る", async () => {
    const { open } = mountWithOpener();
    await open();

    const appearanceNav = [...host.querySelectorAll<HTMLButtonElement>(".settings-nav button")][2]!;
    await act(async () => appearanceNav.click());

    const ocean = host.querySelector<HTMLInputElement>('input[type="radio"][value="ocean"]')!;
    await act(async () => {
      ocean.focus();
      ocean.click();
    });

    expect(settingsService.get().palette).toBe("ocean");
    expect(document.activeElement).toBe(ocean);
  });

  it("AC-I-9: 設定を変更すると一時的な Saved feedback が出て、時間経過で消える", async () => {
    vi.useFakeTimers();
    const { open } = mountWithOpener();
    await open();

    const saved = host.querySelector<HTMLSpanElement>(".settings-saved")!;
    expect(saved.textContent).toBe("");
    expect(saved.classList.contains("is-visible")).toBe(false);

    const autosaveSwitch = host.querySelector<HTMLButtonElement>('button[aria-label="自動保存"]')!;
    await act(async () => autosaveSwitch.click());

    expect(saved.textContent).toBe("設定を保存しました");
    expect(saved.classList.contains("is-visible")).toBe(true);
    expect(native.contextMenuStatus).toHaveBeenCalled();

    await act(() => vi.advanceTimersByTime(1100));
    expect(saved.textContent).toBe("");
    expect(saved.classList.contains("is-visible")).toBe(false);
  });
});
