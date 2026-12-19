// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Toast, type ToastState } from "./Banner";

/** U-026: 操作を持つ Toast は 6 秒、持たない Toast は 3 秒で消える。 */
describe("Toast の表示時間（U-026）", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.useFakeTimers();
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const plain = (id: number): ToastState => ({ id, message: `知らせ ${id}`, actions: [] });
  const undoable: ToastState = { id: 9, message: "移動しました", actions: [{ label: "元に戻す", onClick: () => {} }] };

  /** App と同じく、描画のたびに新しい onDismiss を渡す。 */
  const render = (toast: ToastState | null, dismiss: () => void) =>
    act(() => root.render(<Toast toast={toast} onDismiss={() => dismiss()} />));

  it.each([
    ["操作なしは 3 秒", plain(1), 3000],
    ["操作ありは 6 秒", undoable, 6000],
  ])("%s: 表示中に再描画が続いても数え直さない", (_name, toast, duration) => {
    const dismiss = vi.fn();
    render(toast, dismiss);
    for (let elapsed = 0; elapsed < duration - 500; elapsed += 500) {
      vi.advanceTimersByTime(500);
      render(toast, dismiss);
    }
    vi.advanceTimersByTime(499);
    expect(dismiss).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(dismiss).toHaveBeenCalledTimes(1);
  });

  it("別の Toast に替わったら、その時点から数え直す", () => {
    const dismiss = vi.fn();
    render(plain(1), dismiss);
    vi.advanceTimersByTime(2000);
    render(plain(2), dismiss);
    vi.advanceTimersByTime(2999);
    expect(dismiss).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(dismiss).toHaveBeenCalledTimes(1);
  });

  it("消すときは最後に描画した onDismiss を呼ぶ", () => {
    const [first, latest] = [vi.fn(), vi.fn()];
    const toast = plain(1);
    render(toast, first);
    render(toast, latest);
    vi.advanceTimersByTime(3000);
    expect(first).not.toHaveBeenCalled();
    expect(latest).toHaveBeenCalledTimes(1);
  });
});
