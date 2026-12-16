// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { onWindowMaximizeChange } from "./index";

const win = vi.hoisted(() => ({
  isMaximized: vi.fn<() => Promise<boolean>>(),
  onResized: vi.fn<(callback: () => void) => Promise<() => void>>(),
}));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => win }));

afterEach(() => {
  vi.unstubAllGlobals();
});

it("リサイズ時の最大化状態の取得に失敗しても次の通知で更新できる", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  win.isMaximized
    .mockResolvedValueOnce(false)
    .mockRejectedValueOnce(new Error("closed"))
    .mockResolvedValueOnce(true);
  win.onResized.mockResolvedValue(() => {});
  const handler = vi.fn();
  const dispose = await onWindowMaximizeChange(handler);
  const resize = win.onResized.mock.calls[0]![0];

  resize();
  await Promise.resolve();
  expect(handler.mock.calls).toEqual([[false]]);
  resize();
  await Promise.resolve();
  expect(handler.mock.calls).toEqual([[false], [true]]);
  dispose();
});
