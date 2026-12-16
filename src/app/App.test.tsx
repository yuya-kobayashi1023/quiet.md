// @vitest-environment jsdom
import { StrictMode, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { documentService } from "@/services/document-service";
import * as native from "@/services/native-bridge";
import { resetFallback } from "@/services/native-bridge/browser-fallback";
import { settingsService } from "@/services/settings-service";
import { workspaceService } from "@/services/workspace-service";

interface DeferredUnsubscribe<T> {
  handler: T;
  unsubscribe: ReturnType<typeof vi.fn<() => void>>;
  resolve: () => void;
}

function createDeferredSubscription<T>() {
  const active = new Set<T>();
  const pending: DeferredUnsubscribe<T>[] = [];

  const subscribe = (handler: T): Promise<() => void> => {
    active.add(handler);
    let resolvePromise!: (fn: () => void) => void;
    const promise = new Promise<() => void>((resolve) => {
      resolvePromise = resolve;
    });
    const unsubscribe = vi.fn(() => {
      active.delete(handler);
    });
    pending.push({
      handler,
      unsubscribe,
      resolve: () => resolvePromise(unsubscribe),
    });
    return promise;
  };

  return { active, pending, subscribe };
}

describe("App の非同期イベント購読の解除", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    resetFallback();
    // 起動時の副作用を最小限に抑え、購読のライフサイクルだけを検証する。
    vi.spyOn(settingsService, "load").mockResolvedValue();
    vi.spyOn(native, "takeLaunchTarget").mockResolvedValue(null);
    vi.spyOn(native, "registerDocumentWindow").mockResolvedValue();
    vi.spyOn(native, "onWindowClose").mockResolvedValue(() => {});
    vi.spyOn(workspaceService, "open").mockResolvedValue({
      rootPath: "/notes",
      name: "notes",
      documents: [],
      truncated: false,
    });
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

  it("購読の Promise が解決する前に unmount されても、解決後に購読解除される", async () => {
    const fileChange = createDeferredSubscription<(event: native.FileWatchEvent) => void>();
    const openTarget = createDeferredSubscription<(target: native.OpenTarget) => void>();
    const dropRejected = createDeferredSubscription<() => void>();

    vi.spyOn(native, "onFileChange").mockImplementation(fileChange.subscribe);
    vi.spyOn(native, "onOpenTarget").mockImplementation(openTarget.subscribe);
    vi.spyOn(native, "onDropRejected").mockImplementation(dropRejected.subscribe);

    await act(async () => {
      root.render(<App />);
    });

    expect(fileChange.pending).toHaveLength(1);
    expect(openTarget.pending).toHaveLength(1);
    expect(dropRejected.pending).toHaveLength(1);

    // Promise が解決する前に unmount する。
    await act(async () => {
      root.unmount();
    });

    // cleanup 後に Promise が解決した場合でも、返された unsubscribe が必ず呼ばれること。
    fileChange.pending[0]!.resolve();
    openTarget.pending[0]!.resolve();
    dropRejected.pending[0]!.resolve();
    await act(async () => {
      await Promise.resolve();
    });

    expect(fileChange.pending[0]!.unsubscribe).toHaveBeenCalledTimes(1);
    expect(openTarget.pending[0]!.unsubscribe).toHaveBeenCalledTimes(1);
    expect(dropRejected.pending[0]!.unsubscribe).toHaveBeenCalledTimes(1);
    expect(fileChange.active.size).toBe(0);
    expect(openTarget.active.size).toBe(0);
    expect(dropRejected.active.size).toBe(0);
  });

  it("StrictMode の再マウントで初回の購読がリークせず、イベントが二重発火しない", async () => {
    const fileChange = createDeferredSubscription<(event: native.FileWatchEvent) => void>();
    const openTarget = createDeferredSubscription<(target: native.OpenTarget) => void>();
    const dropRejected = createDeferredSubscription<() => void>();

    vi.spyOn(native, "onFileChange").mockImplementation(fileChange.subscribe);
    vi.spyOn(native, "onOpenTarget").mockImplementation(openTarget.subscribe);
    vi.spyOn(native, "onDropRejected").mockImplementation(dropRejected.subscribe);
    const handleExternalChange = vi
      .spyOn(documentService, "handleExternalChange")
      .mockResolvedValue();

    await act(async () => {
      root.render(
        <StrictMode>
          <App />
        </StrictMode>,
      );
    });

    // StrictMode により effect が 2 回走る（1 回目は cleanup 済み、2 回目が有効）。
    expect(fileChange.pending).toHaveLength(2);
    expect(openTarget.pending).toHaveLength(2);
    expect(dropRejected.pending).toHaveLength(2);

    // 1 回目・2 回目ともマウント後に解決する。
    for (const sub of [fileChange, openTarget, dropRejected]) {
      sub.pending[0]!.resolve();
      sub.pending[1]!.resolve();
    }
    await act(async () => {
      await Promise.resolve();
    });

    // 1 回目は即座に解除され、2 回目だけが有効なまま残る。
    expect(fileChange.pending[0]!.unsubscribe).toHaveBeenCalledTimes(1);
    expect(fileChange.pending[1]!.unsubscribe).not.toHaveBeenCalled();
    expect(fileChange.active.size).toBe(1);

    expect(openTarget.pending[0]!.unsubscribe).toHaveBeenCalledTimes(1);
    expect(openTarget.pending[1]!.unsubscribe).not.toHaveBeenCalled();
    expect(openTarget.active.size).toBe(1);

    expect(dropRejected.pending[0]!.unsubscribe).toHaveBeenCalledTimes(1);
    expect(dropRejected.pending[1]!.unsubscribe).not.toHaveBeenCalled();
    expect(dropRejected.active.size).toBe(1);

    // ファイル変更イベントが 1 回だけ処理される。
    const revision = { modifiedAt: 1000, size: 10, contentHash: "abc" };
    for (const listener of fileChange.active) {
      listener({ type: "changed", path: "/notes/a.md", revision });
    }
    expect(handleExternalChange).toHaveBeenCalledTimes(1);

    // 通常の unmount（解決後）でも 2 回目の購読が解除される。
    await act(async () => {
      root.unmount();
    });
    expect(fileChange.pending[1]!.unsubscribe).toHaveBeenCalledTimes(1);
    expect(openTarget.pending[1]!.unsubscribe).toHaveBeenCalledTimes(1);
    expect(dropRejected.pending[1]!.unsubscribe).toHaveBeenCalledTimes(1);
    expect(fileChange.active.size).toBe(0);
    expect(openTarget.active.size).toBe(0);
    expect(dropRejected.active.size).toBe(0);
  });
});

describe("App 起動時の復元（AC-O-3 / AC-H-11）", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    resetFallback();
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    delete document.documentElement.dataset.theme;
    delete document.documentElement.dataset.palette;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await documentService.close();
  });

  it("AC-O-3 AC-H-11: 再起動時に保存済みの設定・Theme・最終選択ファイルを復元する", async () => {
    vi.spyOn(native, "loadAppSettings").mockResolvedValue({
      theme: "dark",
      palette: "iris",
      fontSize: 16,
      openLastNoteOnLaunch: true,
      lastWorkspace: "/notes",
    });
    vi.spyOn(native, "openWorkspace").mockResolvedValue({
      rootPath: "/notes",
      name: "notes",
      documents: [
        {
          relativePath: "a.md",
          path: "/notes/a.md",
          filename: "a.md",
          title: "a",
          modifiedAt: 1000,
          createdAt: 1000,
          size: 4,
        },
        {
          relativePath: "b.md",
          path: "/notes/b.md",
          filename: "b.md",
          title: "b",
          modifiedAt: 1000,
          createdAt: 1000,
          size: 4,
        },
      ],
      truncated: false,
      metadata: {
        version: 1,
        archived: [],
        pinned: [],
        lastOpened: "b.md",
        expandedFolders: [],
      },
    });
    vi.spyOn(native, "takeLaunchTarget").mockResolvedValue(null);
    vi.spyOn(native, "registerDocumentWindow").mockResolvedValue();
    vi.spyOn(native, "onWindowClose").mockResolvedValue(() => {});
    vi.spyOn(native, "onFileChange").mockResolvedValue(() => {});
    vi.spyOn(native, "onOpenTarget").mockResolvedValue(() => {});
    vi.spyOn(native, "onDropRejected").mockResolvedValue(() => {});
    const openDoc = vi.spyOn(documentService, "open").mockResolvedValue(true);

    await act(async () => {
      root.render(<App />);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(settingsService.get()).toMatchObject({
      theme: "dark",
      palette: "iris",
      fontSize: 16,
    });
    expect(document.documentElement.dataset).toMatchObject({
      theme: "dark",
      palette: "iris",
    });
    expect(openDoc).toHaveBeenCalledWith("/notes/b.md");
  });
});
