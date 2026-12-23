// @vitest-environment jsdom
/**
 * 変更履歴（ADR-037 §4）を初めて開くとき、遅延読み込みが終わるまでの間に文書が替わった場合。
 * 読み込みを止めておけるよう、このファイルだけで HistoryPanel の import を待たせる。
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { documentService } from "@/services/document-service";
import * as native from "@/services/native-bridge";
import * as historyBridge from "@/services/native-bridge/history";
import { externalWrite, resetFallback, seedHistory } from "@/services/native-bridge/browser-fallback";
import { settingsService } from "@/services/settings-service";
import { workspaceService } from "@/services/workspace-service";
import { App } from "./App";

const gate = vi.hoisted(() => {
  let release!: () => void;
  const opened = new Promise<void>((resolve) => (release = resolve));
  return { opened, release };
});

vi.mock("@/features/history/HistoryPanel", async (importOriginal) => {
  await gate.opened;
  return importOriginal();
});

if (!("getClientRects" in Range.prototype)) {
  Object.defineProperty(Range.prototype, "getClientRects", {
    value: () => ({ length: 0, item: () => null, [Symbol.iterator]: [][Symbol.iterator] }),
  });
}

if (!("scrollIntoView" in Element.prototype)) {
  Object.defineProperty(Element.prototype, "scrollIntoView", { value() {} });
}

const PATH = "/notes/a.md";
const OTHER = "/notes/b.md";
let host: HTMLDivElement;
let root: Root;

const tick = (ms = 10) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"][aria-label="変更履歴"]');

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  resetFallback();
  settingsService.update({ openLastNoteOnLaunch: false, lastWorkspace: null, viewMode: "write" });
  vi.spyOn(settingsService, "load").mockResolvedValue();
  vi.spyOn(native, "takeLaunchTarget").mockResolvedValue(null);
  vi.spyOn(native, "registerDocumentWindow").mockResolvedValue();
  vi.spyOn(native, "onOpenTarget").mockResolvedValue(() => {});
  vi.spyOn(native, "onDropRejected").mockResolvedValue(() => {});
  vi.spyOn(native, "onWindowClose").mockResolvedValue(() => {});
  vi.spyOn(workspaceService, "open").mockResolvedValue({ rootPath: "/notes", name: "notes", documents: [], truncated: false });
  vi.spyOn(workspaceService, "refresh").mockResolvedValue();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await documentService.close();
});

it("AC-S-7: 初めて開く読み込みの間に別の文書へ移ったら、移った先の履歴を開かない", async () => {
  externalWrite(PATH, "今の文書");
  externalWrite(OTHER, "別の文書");
  seedHistory(PATH, { at: Date.now() - 60_000, trigger: "save", content: "今の文書の昔" });
  seedHistory(OTHER, { at: Date.now() - 60_000, trigger: "save", content: "別の文書の昔" });
  await documentService.open(PATH);
  await act(async () => {
    root.render(<App />);
  });
  await tick();
  const list = vi.spyOn(historyBridge, "listHistory");

  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true }));
  });
  const find = () => [...document.querySelectorAll<HTMLElement>(".palette-row")].find((r) => r.textContent === "変更履歴…");
  for (let i = 0; i < 100 && !find(); i += 1) await tick();
  const entry = find();
  expect(entry).toBeDefined();
  await act(async () => {
    entry!.click();
  });
  await tick();
  // 読み込みが終わる前に別の文書を開く。
  await act(() => documentService.open(OTHER));
  expect(documentService.session!.path).toBe(OTHER);
  await act(async () => gate.release());
  await act(async () => {
    await import("@/features/history/HistoryPanel");
  });
  await tick(50);

  expect(dialog()).toBeNull();
  expect(list).not.toHaveBeenCalled();
});
