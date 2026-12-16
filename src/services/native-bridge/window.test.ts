// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { onFileChange, onWindowMaximizeChange } from "./index";

const win = vi.hoisted(() => ({
  isMaximized: vi.fn<() => Promise<boolean>>(),
  onResized: vi.fn<(callback: () => void) => Promise<() => void>>(),
  listen: vi.fn<(event: string, handler: (e: { payload: unknown }) => void) => Promise<() => void>>(),
}));
const globalListen = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => win }));
vi.mock("@tauri-apps/api/event", () => ({ listen: globalListen }));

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

// 監査 4: グローバルな listen は他の Window 宛の emit_to も受け取り、別フォルダの変更を読み直してしまう。
it("AC-K-1: 外部変更は自分の Window 宛だけを購読し、グローバルな listen を使わない", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  const unlisten = vi.fn();
  win.listen.mockResolvedValue(unlisten);
  const handler = vi.fn();

  const dispose = await onFileChange(handler);
  expect(globalListen).not.toHaveBeenCalled();
  expect(win.listen).toHaveBeenCalledTimes(1);
  expect(win.listen.mock.calls[0]![0]).toBe("quiet://file-change");
  const event = { type: "removed", path: "C:/A/note.md" };
  win.listen.mock.calls[0]![1]({ payload: event });
  expect(handler).toHaveBeenCalledWith(event);
  dispose();
  expect(unlisten).toHaveBeenCalledTimes(1);
});
