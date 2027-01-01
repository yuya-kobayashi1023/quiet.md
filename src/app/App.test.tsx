// @vitest-environment jsdom
import { StrictMode, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { documentService, RECOVERY_WARNING } from "@/services/document-service";
import * as native from "@/services/native-bridge";
import {
  externalWrite,
  resetFallback,
  seedRecovery,
  setFallbackExternalKeepError,
} from "@/services/native-bridge/browser-fallback";
import { settingsService } from "@/services/settings-service";
import { workspaceService } from "@/services/workspace-service";

// jsdom の Range には getClientRects が無く、CodeMirror の計測 rAF が未処理例外になる。
if (!("getClientRects" in Range.prototype)) {
  Object.defineProperty(Range.prototype, "getClientRects", {
    value: () => [] as unknown as DOMRectList,
  });
}
if (!("getBoundingClientRect" in Range.prototype)) {
  Object.defineProperty(Range.prototype, "getBoundingClientRect", {
    value: () => new DOMRect(),
  });
}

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

describe("データ消失リスク通知の Inline banner 昇格（ADR-036 §2.2(B)）", () => {
  let host: HTMLDivElement;
  let root: Root;

  const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    resetFallback();
    settingsService.update({
      openLastNoteOnLaunch: false,
      lastWorkspace: null,
      viewMode: "write",
      focusMode: false,
      typewriterMode: false,
      zenMode: false,
    });
    vi.spyOn(settingsService, "load").mockResolvedValue();
    vi.spyOn(native, "takeLaunchTarget").mockResolvedValue(null);
    vi.spyOn(native, "registerDocumentWindow").mockResolvedValue();
    vi.spyOn(native, "onOpenTarget").mockResolvedValue(() => {});
    vi.spyOn(native, "onDropRejected").mockResolvedValue(() => {});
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
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await documentService.close();
  });

  it("復元スナップショット更新失敗（recoveryWarning）は role=alert の持続バナーで表示し、3秒後も消えず原本保存を止めず閉じるで解消する", async () => {
    vi.spyOn(native, "onWindowClose").mockResolvedValue(() => {});
    vi.spyOn(native, "onFileChange").mockResolvedValue(() => {});
    seedRecovery("/notes/a.md", "# A\n古い復元候補");
    await documentService.open("/notes/a.md");
    documentService.acceptRecovered();
    documentService.edit("# A\n最新の本文");
    vi.spyOn(native, "writeRecoverySnapshot").mockRejectedValue(
      new native.NativeError("IO_ERROR"),
    );

    await act(async () => {
      root.render(<App />);
      await flushMicrotasks();
    });

    await act(async () => {
      await documentService.save();
    });

    // 原本への保存自体は止めず、saveState は clean / problem は null（G-025 維持）。
    expect((await native.readDocument("/notes/a.md")).content).toBe("# A\n最新の本文");
    expect(documentService.session?.saveState).toBe("clean");
    expect(documentService.session?.problem).toBeNull();

    // Toast ではなく role="alert" + アイコン付きの Inline banner で出る。
    expect(host.querySelector(".toast")).toBeNull();
    expect(host.querySelector('.sr-only[role="status"]')?.textContent).toBe("");
    const banner = host.querySelector<HTMLElement>('.banner[role="alert"]');
    expect(banner?.textContent).toContain(RECOVERY_WARNING);
    expect(banner?.querySelector("svg")).not.toBeNull();

    // 3 秒以上（10 秒）経過しても自動消滅しない。
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    expect(host.querySelector('.banner[role="alert"]')?.textContent).toContain(RECOVERY_WARNING);

    // 「閉じる」で明示的に解消できる。
    const closeBtn = [...banner!.querySelectorAll("button")].find(
      (b) => b.textContent === "閉じる",
    )!;
    await act(async () => {
      closeBtn.click();
    });
    expect(host.querySelector('.banner[role="alert"]')).toBeNull();
  });

  it("外部変更の読み込み失敗（externalChangeError）は role=alert の持続バナーで表示し、3秒後も消えず再読み込みで最新本文へ更新し閉じるでも解消できる", async () => {
    vi.spyOn(native, "onWindowClose").mockResolvedValue(() => {});
    let emitFileChange!: (event: native.FileWatchEvent) => void;
    vi.spyOn(native, "onFileChange").mockImplementation(async (handler) => {
      emitFileChange = handler;
      return () => {};
    });

    await documentService.open("/notes/a.md");
    await act(async () => {
      root.render(<App />);
      await flushMicrotasks();
    });

    const readSpy = vi
      .spyOn(native, "readDocument")
      .mockRejectedValueOnce(new native.NativeError("IO_ERROR"));
    externalWrite("/notes/a.md", "# A\n外で更新された本文");

    await act(async () => {
      emitFileChange({
        type: "changed",
        path: "/notes/a.md",
        revision: { modifiedAt: 2000, size: 30, contentHash: "ext-1" },
      });
      await flushMicrotasks();
    });

    // 既存セッションの内容は壊さず、Toast ではなく持続する Inline banner を出す。
    expect(documentService.session?.text).toBe("# A\n");
    expect(host.querySelector(".toast")).toBeNull();
    expect(host.querySelector('.sr-only[role="status"]')?.textContent).toBe("");
    const banner = host.querySelector<HTMLElement>('.banner[role="alert"]');
    expect(banner?.textContent).toContain("外部の変更を読み込めませんでした");
    expect(banner?.querySelector("svg")).not.toBeNull();

    // 3 秒以上（10 秒）経過しても消えない。
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    expect(host.querySelector('.banner[role="alert"]')?.textContent).toContain(
      "外部の変更を読み込めませんでした",
    );

    // 「再読み込み」で最新本文へ更新され、バナーが解消する。
    readSpy.mockRestore();
    const reloadBtn = [...banner!.querySelectorAll("button")].find(
      (b) => b.textContent === "再読み込み",
    )!;
    await act(async () => {
      reloadBtn.click();
      await flushMicrotasks();
    });
    expect(documentService.session?.text).toBe("# A\n外で更新された本文");
    expect(host.querySelector('.banner[role="alert"]')).toBeNull();

    // 再度失敗したときは「閉じる」でバナーを閉じられる（本文は保持）。
    vi.spyOn(native, "readDocument").mockRejectedValueOnce(new native.NativeError("IO_ERROR"));
    await act(async () => {
      emitFileChange({
        type: "changed",
        path: "/notes/a.md",
        revision: { modifiedAt: 3000, size: 32, contentHash: "ext-2" },
      });
      await flushMicrotasks();
    });
    const banner2 = host.querySelector<HTMLElement>('.banner[role="alert"]');
    expect(banner2?.textContent).toContain("外部の変更を読み込めませんでした");
    const closeBtn = [...banner2!.querySelectorAll("button")].find(
      (b) => b.textContent === "閉じる",
    )!;
    await act(async () => {
      closeBtn.click();
    });
    expect(host.querySelector('.banner[role="alert"]')).toBeNull();
    expect(documentService.session?.text).toBe("# A\n外で更新された本文");
  });

  it.each([
    ["別文書", "/notes/b.md", "成功"],
    ["別文書", "/notes/b.md", "失敗"],
    ["同じ文書", "/notes/a.md", "成功"],
    ["同じ文書", "/notes/a.md", "失敗"],
  ])("外部変更の古い再試行が新しい警告を消さず書き換えない（%s %s、再試行は%s）", async (_, path, result) => {
    let emitFileChange!: (event: native.FileWatchEvent) => void;
    vi.spyOn(native, "onWindowClose").mockResolvedValue(() => {});
    vi.spyOn(native, "onFileChange").mockImplementation(async (handler) => {
      emitFileChange = handler;
      return () => {};
    });
    const first = "/notes/a.md";
    await documentService.open(first);
    await act(async () => {
      root.render(<App />);
      await flushMicrotasks();
    });

    const read = vi.spyOn(native, "readDocument");
    const failChange = async (target: string, text: string) => {
      externalWrite(target, text);
      const revision = await native.documentRevision(target);
      read.mockRejectedValueOnce(new native.NativeError("IO_ERROR"));
      await act(async () => {
        emitFileChange({ type: "changed", path: target, revision });
        await flushMicrotasks();
      });
    };
    const banner = () => host.querySelector('.banner[role="alert"]');
    const retry = async () => {
      const button = [...banner()!.querySelectorAll("button")].find(
        (b) => b.textContent === "再読み込み",
      )!;
      await act(async () => {
        button.click();
        await flushMicrotasks();
      });
    };

    await failChange(first, "最初の外部変更");
    const old = await native.readDocument(first);
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    read.mockImplementationOnce(async () => {
      await pending;
      if (result === "失敗") throw new native.NativeError("IO_ERROR");
      return old;
    });
    await retry();
    if (path !== first) {
      await act(async () => {
        await documentService.open(path);
      });
    }
    const before = documentService.session?.text;
    await failChange(path, "新しい外部変更");
    const warning = banner()?.textContent;
    expect(warning).toContain("外部の変更を読み込めませんでした");

    await act(async () => {
      finish();
      await flushMicrotasks();
    });
    expect(documentService.session?.text).toBe(before);
    expect(banner()?.textContent).toBe(warning);
    await retry();
    expect(documentService.session?.text).toBe("新しい外部変更");
    expect(banner()).toBeNull();
  });

  it("外部変更の読み込み失敗のあと打鍵して dirty になってから「再読み込み」を押しても、本文を置き換えず競合バナーで明示的な選択を求める", async () => {
    let emitFileChange!: (event: native.FileWatchEvent) => void;
    vi.spyOn(native, "onWindowClose").mockResolvedValue(() => {});
    vi.spyOn(native, "onFileChange").mockImplementation(async (handler) => {
      emitFileChange = handler;
      return () => {};
    });

    await documentService.open("/notes/a.md");
    await act(async () => {
      root.render(<App />);
      await flushMicrotasks();
    });

    const readSpy = vi
      .spyOn(native, "readDocument")
      .mockRejectedValueOnce(new native.NativeError("IO_ERROR"));
    externalWrite("/notes/a.md", "# A\n外で更新された本文");
    await act(async () => {
      emitFileChange({
        type: "changed",
        path: "/notes/a.md",
        revision: { modifiedAt: 2000, size: 30, contentHash: "ext-1" },
      });
      await flushMicrotasks();
    });
    readSpy.mockRestore();

    // 失敗バナーが出ている間に打鍵して dirty にする。
    await act(async () => {
      documentService.edit("# A\n打鍵した本文");
    });
    expect(documentService.session?.saveState).toBe("dirty");

    const banner = host.querySelector<HTMLElement>('.banner[role="alert"]');
    const reloadBtn = [...banner!.querySelectorAll("button")].find(
      (b) => b.textContent === "再読み込み",
    )!;
    await act(async () => {
      reloadBtn.click();
      await flushMicrotasks();
    });

    // 本文は打鍵したまま。競合バナーで「自分の変更を残す / ディスクから再読込」を選ばせる。
    expect(documentService.session?.text).toBe("# A\n打鍵した本文");
    expect(documentService.session?.saveState).toBe("conflict");
    const banners = [...host.querySelectorAll<HTMLElement>('.banner[role="alert"]')];
    expect(banners.some((b) => b.textContent?.includes("外部の変更を読み込めませんでした"))).toBe(false);
    const conflict = banners.find((b) => b.textContent?.includes("エディタの外で変更されました"));
    expect(conflict).toBeDefined();
    const labels = [...conflict!.querySelectorAll("button")].map((b) => b.textContent);
    expect(labels).toEqual(expect.arrayContaining(["自分の変更を残す", "ディスクから再読込"]));

    // 明示的に「自分の変更を残す」を選ぶと、打鍵した本文がディスクへ書かれる。
    const keepMine = [...conflict!.querySelectorAll("button")].find(
      (b) => b.textContent === "自分の変更を残す",
    )!;
    await act(async () => {
      keepMine.click();
      await flushMicrotasks();
    });
    expect((await native.readDocument("/notes/a.md")).content).toBe("# A\n打鍵した本文");
    expect(documentService.session?.saveState).toBe("clean");
  });

  it.each([
    ["EXTERNAL_NOT_KEPT", "外部の版を履歴に残せませんでした。", ["差分を見る", "もう一度試す", "ディスクから再読込", "コピーを保存…"]],
    ["EXTERNAL_TOO_LARGE", "外部の版が大きすぎて履歴に残せません。", ["差分を見る", "ディスクから再読込", "コピーを保存…"]],
  ] as const)(
    "AC-T-6: 外部の版を履歴に残せない（%s）と、競合のまま banner の文言を変え、控えなしで上書きする操作を出さない",
    async (code, message, expected) => {
      vi.spyOn(native, "onWindowClose").mockResolvedValue(() => {});
      await documentService.open("/notes/a.md");
      await act(async () => {
        root.render(<App />);
        await flushMicrotasks();
      });
      await act(async () => {
        documentService.edit("# A\n自分の本文");
        externalWrite("/notes/a.md", "# A\n外部の本文");
        await documentService.handleExternalChange(
          "/notes/a.md",
          await native.documentRevision("/notes/a.md"),
        );
      });
      setFallbackExternalKeepError(code);
      const conflictBanner = () =>
        [...host.querySelectorAll<HTMLElement>('.banner[role="alert"]')].find((b) =>
          [...b.querySelectorAll("button")].some((button) => button.textContent === "コピーを保存…"),
        )!;
      const keepMine = [...conflictBanner().querySelectorAll("button")].find(
        (b) => b.textContent === "自分の変更を残す",
      )!;
      await act(async () => {
        keepMine.click();
        await flushMicrotasks();
      });

      expect((await native.readDocument("/notes/a.md")).content).toBe("# A\n外部の本文");
      const banner = conflictBanner();
      expect(banner.textContent).toContain(message);
      const labels = [...banner.querySelectorAll("button")].map((b) => b.textContent);
      expect(labels).toEqual(expected);

      if (code === "EXTERNAL_NOT_KEPT") {
        setFallbackExternalKeepError(null);
        const retry = [...banner.querySelectorAll("button")].find((b) => b.textContent === "もう一度試す")!;
        await act(async () => {
          retry.click();
          await flushMicrotasks();
        });
        expect((await native.readDocument("/notes/a.md")).content).toBe("# A\n自分の本文");
        expect(documentService.session?.saveState).toBe("clean");
      } else {
        // 競合のままだと afterEach の close が文書を閉じられず、次のテストへ残る。外部の版を採って片付ける。
        await act(async () => {
          await documentService.reloadFromDisk();
        });
      }
    },
  );

  it("新しいバナー3種（closeGuardError・recoveryWarning・externalChangeError）は Split では編集側、Read では Preview 側に1つずつ表示される", async () => {
    vi.spyOn(native, "onWindowClose").mockRejectedValue(new native.NativeError("IO_ERROR"));
    let emitFileChange!: (event: native.FileWatchEvent) => void;
    vi.spyOn(native, "onFileChange").mockImplementation(async (handler) => {
      emitFileChange = handler;
      return () => {};
    });
    let warn!: (message: string) => void;
    vi.spyOn(documentService, "onRecoveryWarning").mockImplementation((listener) => {
      warn = listener;
      return () => {};
    });
    // Split / Read の Preview が使う。jsdom には無い。
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    const before = settingsService.get().viewMode;
    settingsService.update({ viewMode: "split" });

    try {
      await documentService.open("/notes/a.md");
      await act(async () => {
        root.render(<App />);
        await flushMicrotasks();
      });
      vi.spyOn(native, "readDocument").mockRejectedValueOnce(new native.NativeError("IO_ERROR"));
      await act(async () => {
        warn(RECOVERY_WARNING);
        emitFileChange({
          type: "changed",
          path: "/notes/a.md",
          revision: { modifiedAt: 2000, size: 30, contentHash: "ext-1" },
        });
        await flushMicrotasks();
      });

      const messages = [
        "終了時の保存確認を開始できませんでした",
        RECOVERY_WARNING,
        "外部の変更を読み込めませんでした",
      ];
      const bannersIn = (selector: string) =>
        [...host.querySelectorAll<HTMLElement>(`${selector} .banner[role="alert"]`)].map(
          (b) => b.textContent ?? "",
        );
      const expectOnlyIn = (pane: string, other: string) => {
        const shown = bannersIn(pane);
        for (const message of messages) {
          expect(shown.filter((text) => text.includes(message))).toHaveLength(1);
        }
        expect(bannersIn(other)).toHaveLength(0);
      };

      expectOnlyIn(".editor-pane", ".preview-pane");

      await act(async () => {
        settingsService.update({ viewMode: "read" });
        await flushMicrotasks();
      });
      expectOnlyIn(".preview-pane", ".editor-pane");

      await act(async () => {
        settingsService.update({ viewMode: "split" });
        await flushMicrotasks();
      });
      expectOnlyIn(".editor-pane", ".preview-pane");
    } finally {
      settingsService.update({ viewMode: before });
    }
  });

  it("ADR-036 §2.2(B): 名前変更の失敗（.title-error）は role=alert で支援技術に伝える", async () => {
    vi.spyOn(native, "onWindowClose").mockResolvedValue(() => {});
    vi.spyOn(native, "onFileChange").mockResolvedValue(() => {});
    vi.spyOn(documentService, "rename").mockRejectedValue(new native.NativeError("IO_ERROR"));

    await documentService.open("/notes/a.md");
    await act(async () => {
      root.render(<App />);
      await flushMicrotasks();
    });

    const title = host.querySelector<HTMLTextAreaElement>(".title-input")!;
    await act(async () => {
      title.focus();
      // React の onChange を起こすため、prototype の setter で値を入れる（呼び出し時の this は title）。
      // oxlint-disable-next-line typescript/unbound-method -- 下の setValue.call で this を明示する。
      const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      setValue.call(title, "新しい名前");
      title.dispatchEvent(new Event("input", { bubbles: true }));
      await flushMicrotasks();
    });
    await act(async () => {
      title.blur();
      await flushMicrotasks();
    });

    const error = host.querySelector<HTMLElement>(".title-error");
    expect(error).not.toBeNull();
    expect(error?.getAttribute("role")).toBe("alert");
  });

  it("終了時の保存確認登録失敗（closeGuardError）はノート未選択の空状態でも role=alert の持続バナーで表示し、3秒後も消えず再試行と閉じるで解消する", async () => {
    vi.spyOn(native, "onFileChange").mockResolvedValue(() => {});
    let attempts = 0;
    vi.spyOn(native, "onWindowClose").mockImplementation(async () => {
      attempts += 1;
      if (attempts === 1) throw new native.NativeError("IO_ERROR");
      return () => {};
    });

    await act(async () => {
      root.render(<App />);
      await flushMicrotasks();
    });

    // ノート未選択（.empty-state）でも持続する Inline banner が描画される。
    expect(documentService.session).toBeNull();
    expect(host.querySelector(".toast")).toBeNull();
    expect(host.querySelector('.sr-only[role="status"]')?.textContent).toBe("");
    const banner = host.querySelector<HTMLElement>('.empty-state .banner[role="alert"]');
    expect(banner?.textContent).toContain("終了時の保存確認を開始できませんでした");
    expect(banner?.querySelector("svg")).not.toBeNull();

    // 3 秒以上（10 秒）経過しても自動消滅しない。
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    expect(
      host.querySelector('.empty-state .banner[role="alert"]')?.textContent,
    ).toContain("終了時の保存確認を開始できませんでした");

    // 「再試行」で購読登録に成功するとバナーが消える。
    const retryBtn = [...banner!.querySelectorAll("button")].find(
      (b) => b.textContent === "再試行",
    )!;
    await act(async () => {
      retryBtn.click();
      await flushMicrotasks();
    });
    expect(attempts).toBe(2);
    expect(host.querySelector('.banner[role="alert"]')).toBeNull();

    // 常に失敗する状態で再マウントしたときは「閉じる」で手動解除できる。
    await act(async () => {
      root.unmount();
    });
    vi.spyOn(native, "onWindowClose").mockRejectedValue(new native.NativeError("IO_ERROR"));
    root = createRoot(host);
    await act(async () => {
      root.render(<App />);
      await flushMicrotasks();
    });
    const banner2 = host.querySelector<HTMLElement>('.empty-state .banner[role="alert"]');
    expect(banner2?.textContent).toContain("終了時の保存確認を開始できませんでした");
    const closeBtn = [...banner2!.querySelectorAll("button")].find(
      (b) => b.textContent === "閉じる",
    )!;
    await act(async () => {
      closeBtn.click();
    });
    expect(host.querySelector('.banner[role="alert"]')).toBeNull();
  });

  it("ADR-036: フォーカス切替は Write では Status bar 表示も Toast も出さず、Read では Status bar 端に約 2 秒表示し、.sr-only は常時伝える", async () => {
    vi.spyOn(native, "onWindowClose").mockResolvedValue(() => {});
    vi.spyOn(native, "onFileChange").mockResolvedValue(() => {});
    settingsService.update({ viewMode: "write", focusMode: false, zenMode: false });
    await documentService.open("/notes/a.md");

    await act(async () => {
      root.render(<App />);
      await flushMicrotasks();
    });

    // Write モード: F8 でフォーカスモード切替 → Toast なし・Status bar cue なし・.sr-only 通知あり
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "F8", bubbles: true }));
    });
    expect(host.querySelector(".toast")).toBeNull();
    expect(host.querySelector(".status-cue")).toBeNull();
    expect(host.querySelector('.sr-only[role="status"]')?.textContent).toBe(
      "フォーカスモードをオンにしました",
    );

    // Write モードでも F9 は次の入力まで本文が動かないので、Status bar 端に出す（#107）
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "F9", bubbles: true }));
    });
    expect(host.querySelector(".toast")).toBeNull();
    expect(host.querySelector(".statusbar .status-cue")?.textContent).toBe("タイプライターモード オン");
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "F9", bubbles: true }));
    });
    expect(host.querySelector(".statusbar .status-cue")?.textContent).toBe("タイプライターモード オフ");

    // Read モード: 本文の見た目が変わらないため Status bar 端に約 2 秒間だけ表示する
    await act(async () => {
      settingsService.update({ viewMode: "read" });
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "F8", bubbles: true }));
    });
    expect(host.querySelector(".toast")).toBeNull();
    expect(host.querySelector(".statusbar .status-cue")?.textContent).toBe("フォーカスモード オフ");
    expect(host.querySelector(".topbar .status-cue")).toBeNull();
    expect(host.querySelector('.sr-only[role="status"]')?.textContent).toBe(
      "フォーカスモードをオフにしました",
    );

    // 2 秒後に自動消去される
    await act(async () => {
      vi.advanceTimersByTime(2000);
    });
    expect(host.querySelector(".status-cue")).toBeNull();
    expect(host.querySelector('.sr-only[role="status"]')?.textContent).toBe("");

    // Read + 集中表示（Status bar が display: none で隠れる）: TopBar 端に表示して見失わない
    await act(async () => {
      settingsService.update({ zenMode: true });
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "F8", bubbles: true }));
    });
    expect(host.querySelector(".toast")).toBeNull();
    expect(host.querySelector(".statusbar .status-cue")).toBeNull();
    expect(host.querySelector(".topbar .status-cue")?.textContent).toBe("フォーカスモード オン");
    expect(host.querySelector('.sr-only[role="status"]')?.textContent).toBe(
      "フォーカスモードをオンにしました",
    );
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "F9", bubbles: true }));
    });
    expect(host.querySelector(".topbar .status-cue")?.textContent).toBe("タイプライターモード オン");
    expect(host.querySelector('.sr-only[role="status"]')?.textContent).toBe(
      "タイプライターモードをオンにしました",
    );
    await act(async () => {
      vi.advanceTimersByTime(2000);
    });
    expect(host.querySelector(".status-cue")).toBeNull();
    expect(host.querySelector('.sr-only[role="status"]')?.textContent).toBe("");
  });

  it("ADR-036: 問題バナーのコピー保存は Toast を出さずボタン内のローカル FB と .sr-only で伝え、約 2 秒で元に戻る", async () => {
    vi.spyOn(native, "onWindowClose").mockResolvedValue(() => {});
    vi.spyOn(native, "onFileChange").mockResolvedValue(() => {});
    vi.spyOn(native, "saveMarkdownCopy").mockResolvedValue(true);

    await documentService.open("/notes/a.md");
    documentService.edit("# A\n編集中");
    // 外部削除を発生させて missing 問題バナーを出す
    documentService.handleExternalDelete("/notes/a.md");

    await act(async () => {
      root.render(<App />);
      await flushMicrotasks();
    });

    const banner = host.querySelector<HTMLElement>('.banner[role="alert"]');
    const copyBtn = [...banner!.querySelectorAll("button")].find(
      (b) => b.textContent === "コピーを保存…",
    )!;
    await act(async () => {
      copyBtn.click();
      await flushMicrotasks();
    });

    // Toast は出ず、バナー内ボタンが Check + 完了文言へ切り替わり、読み上げは .sr-only のみに一本化する
    expect(host.querySelector(".toast")).toBeNull();
    expect(banner?.querySelector(".banner-actions")?.getAttribute("aria-live")).toBe("off");
    expect(copyBtn.classList.contains("is-done")).toBe(true);
    expect(copyBtn.getAttribute("aria-label")).toBe("コピーを保存…");
    expect(copyBtn.querySelector('[aria-hidden="true"]')?.textContent).toBe("コピーを保存しました");
    expect(copyBtn.querySelector("svg")).not.toBeNull();
    expect(host.querySelector('.sr-only[role="status"]')?.textContent).toBe(
      "コピーを保存しました",
    );

    // 途中で別の静かな通知が出ても、Check は先に消えず自分の 2 秒を保つ（#107）
    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "F8", bubbles: true }));
    });
    expect(host.querySelector('.sr-only[role="status"]')?.textContent).toContain("フォーカスモードを");
    expect(copyBtn.classList.contains("is-done")).toBe(true);
    await act(async () => {
      vi.advanceTimersByTime(1499);
    });
    expect(copyBtn.classList.contains("is-done")).toBe(true);

    // 2 秒後にボタン文言が元に戻る（accessible name は終始変わらない）
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(copyBtn.classList.contains("is-done")).toBe(false);
    expect(copyBtn.getAttribute("aria-label")).toBeNull();
    expect(copyBtn.textContent).toBe("コピーを保存…");
  });

  it("ADR-041: FileWatchEvent::Created 単独通知を開いている DocumentService へ転送し、欠落後の再作成を競合として検知する", async () => {
    vi.spyOn(native, "onWindowClose").mockResolvedValue(() => {});
    let emitFileChange!: (event: native.FileWatchEvent) => void;
    vi.spyOn(native, "onFileChange").mockImplementation(async (handler) => {
      emitFileChange = handler;
      return () => {};
    });

    await documentService.open("/notes/a.md");
    documentService.setAutosave(false);
    documentService.edit("# A\n未保存の下書き");

    await act(async () => {
      root.render(<App />);
      await flushMicrotasks();
    });

    // 外部削除で missing 状態にする
    await act(async () => {
      externalWrite("/notes/a.md", "# A\n消される前");
      emitFileChange({ type: "removed", path: "/notes/a.md" });
      await flushMicrotasks();
    });
    expect(documentService.session?.saveState).toBe("missing");

    // 別パスの Created は開いている文書へ影響しない
    await act(async () => {
      emitFileChange({ type: "created", path: "/notes/other.md" });
      await flushMicrotasks();
    });
    expect(documentService.session?.saveState).toBe("missing");

    // 開いているパスの実ディスク再作成 + Created 単独通知 → conflict へ遷移し下書きと再作成版を守る
    await act(async () => {
      externalWrite("/notes/a.md", "# A\n外で再作成された本文");
      emitFileChange({ type: "created", path: "/notes/a.md" });
      await flushMicrotasks();
    });
    expect(documentService.session).toMatchObject({
      text: "# A\n未保存の下書き",
      saveState: "conflict",
      problem: { kind: "conflict" },
    });
    expect(documentService.store.get().incoming?.revision.contentHash).toBe(
      (await native.documentRevision("/notes/a.md")).contentHash,
    );

    // afterEach の close が閉じられるようクリーンアップ
    await act(async () => {
      await documentService.reloadFromDisk();
    });
  });
});
