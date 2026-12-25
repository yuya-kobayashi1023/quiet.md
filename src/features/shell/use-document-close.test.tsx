// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { documentService } from "@/services/document-service";
import * as native from "@/services/native-bridge";
import { externalDelete, externalWrite, recoveryState, resetFallback } from "@/services/native-bridge/browser-fallback";
import { useDocumentClose } from "./use-document-close";

// jsdom には dialog の開閉メソッドがない。フォーカスと Esc は実ブラウザで検証する。
// oxlint-disable-next-line typescript/unbound-method -- jsdom の prototype への補完で、呼び出し時の this は dialog。
HTMLDialogElement.prototype.showModal ??= function () {
  this.open = true;
};
// oxlint-disable-next-line typescript/unbound-method -- showModal と同じく prototype に定義するだけ。
HTMLDialogElement.prototype.close ??= function () {
  this.open = false;
};

const cursor = { current: { line: 1, column: 1 } };
const showToast = vi.fn();
let closeApi: ReturnType<typeof useDocumentClose>;

function Shell() {
  closeApi = useDocumentClose(cursor, showToast);
  return closeApi.closeDialog;
}

let requestClose: () => Promise<boolean>;
let unmount: () => void;

beforeEach(async () => {
  showToast.mockClear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  resetFallback();
  await documentService.open("/notes/a.md");
  documentService.edit("書きかけの本文");
  vi.spyOn(native, "onWindowClose").mockImplementation(async (prepare) => {
    requestClose = prepare;
    return () => {};
  });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(<Shell />));
  unmount = () => {
    act(() => root.unmount());
    host.remove();
  };
});

afterEach(async () => {
  unmount();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (documentService.session?.problem) await documentService.close(documentService.session);
  else await documentService.close();
});

it("AC-J: 終了を許可する前に最新の本文を保存し、二重の終了要求を抑える", async () => {
  const close = requestClose();
  expect(await requestClose()).toBe(false);
  expect(await close).toBe(true);
  expect((await native.readDocument("/notes/a.md")).content).toBe("書きかけの本文");
});

it("AC-J: 保存失敗時は、退避のキャンセル・失敗・終了の取り消しで変更を失わない", async () => {
  vi.spyOn(native, "saveDocument").mockRejectedValue(new native.NativeError("PERMISSION_DENIED"));
  const copy = vi
    .spyOn(native, "saveMarkdownCopy")
    .mockResolvedValueOnce(false)
    .mockRejectedValueOnce(new native.NativeError("IO_ERROR"))
    .mockResolvedValueOnce(true);
  let close!: Promise<boolean>;
  await act(async () => {
    close = requestClose();
  });
  const save = () =>
    act(async () => document.querySelector<HTMLButtonElement>("dialog button:last-child")!.click());
  expect(document.querySelector("dialog")?.open).toBe(true);
  await save();
  expect(documentService.session?.text).toBe("書きかけの本文");
  await save();
  expect(document.querySelector('dialog [role="alert"]')?.textContent).toContain("失敗");
  await act(async () => document.querySelector<HTMLButtonElement>("dialog button")!.click());
  expect(await close).toBe(false);
  expect(documentService.session?.text).toBe("書きかけの本文");

  await act(async () => {
    close = requestClose();
  });
  await save();
  expect(copy).toHaveBeenLastCalledWith({
    path: "/notes/a.md",
    content: "書きかけの本文",
    lineEnding: "lf",
    hasBom: false,
  });
  expect(await close).toBe(true);
  expect(documentService.session).toBeNull();
});

it("終了時の保存確認リスナー登録に失敗しても 3 秒 Toast で流さず closeGuardError を維持し、再試行と閉じるで解消できる", async () => {
  unmount();
  vi.useFakeTimers();
  try {
    let calls = 0;
    vi.spyOn(native, "onWindowClose").mockImplementation(async (prepare) => {
      calls += 1;
      if (calls === 1) throw new native.NativeError("IO_ERROR");
      requestClose = prepare;
      return () => {};
    });
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    unmount = () => {
      act(() => root.unmount());
      host.remove();
    };
    await act(async () => {
      root.render(<Shell />);
      await Promise.resolve();
    });

    expect(closeApi.closeGuardError).toBe(true);
    expect(showToast).not.toHaveBeenCalled();

    // 3 秒以上経過しても自動消滅しない（ADR-036 §2.2(B)）。
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    expect(closeApi.closeGuardError).toBe(true);

    // 再試行でリスナー登録に成功すると解除され、終了時の保存保護が機能する。
    await act(async () => {
      closeApi.retryCloseGuard();
      await Promise.resolve();
    });
    expect(calls).toBe(2);
    expect(closeApi.closeGuardError).toBe(false);
    expect(await requestClose()).toBe(true);
    expect((await native.readDocument("/notes/a.md")).content).toBe("書きかけの本文");

    // 再度失敗したときは手動の「閉じる」で明示解除できる。
    unmount();
    vi.spyOn(native, "onWindowClose").mockRejectedValue(new native.NativeError("IO_ERROR"));
    const host2 = document.body.appendChild(document.createElement("div"));
    const root2 = createRoot(host2);
    unmount = () => {
      act(() => root2.unmount());
      host2.remove();
    };
    await act(async () => {
      root2.render(<Shell />);
      await Promise.resolve();
    });
    expect(closeApi.closeGuardError).toBe(true);
    await act(async () => {
      closeApi.dismissCloseGuardError();
    });
    expect(closeApi.closeGuardError).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it("破棄して閉じる退避に失敗したときは data_risk_supplement Toast で知らせ、ノートを開いたままにする", async () => {
  vi.spyOn(native, "saveDocument").mockRejectedValue(new native.NativeError("PERMISSION_DENIED"));
  vi.spyOn(native, "writeRecoverySnapshot").mockRejectedValue(new native.NativeError("IO_ERROR"));

  let close!: Promise<boolean>;
  await act(async () => {
    close = requestClose();
  });
  expect(document.querySelector("dialog")?.open).toBe(true);

  await act(async () => {
    document.querySelector<HTMLButtonElement>("dialog button.discard")!.click();
  });

  expect(await close).toBe(false);
  expect(documentService.session?.text).toBe("書きかけの本文");
  expect(showToast).toHaveBeenCalledWith({
    urgency: "data_risk_supplement",
    message: "変更を退避できなかったため、ノートを開いたままにしました",
  });
});

it("確認を出しているあいだに本文が替わったら、前の本文への破棄の許可を使わず、今の本文でもう一度確かめる", async () => {
  vi.spyOn(native, "saveDocument").mockRejectedValue(new native.NativeError("PERMISSION_DENIED"));
  let close!: Promise<boolean>;
  await act(async () => {
    close = requestClose();
  });
  await act(async () => documentService.edit("確認のあとに替わった本文"));
  const discard = () => document.querySelector<HTMLButtonElement>("dialog button.discard");
  await act(async () => discard()!.click());

  expect(document.querySelector("dialog")?.open).toBe(true);
  expect(documentService.session?.text).toBe("確認のあとに替わった本文");
  expect(showToast).not.toHaveBeenCalled();

  await act(async () => discard()!.click());
  expect(await close).toBe(true);
  expect(recoveryState().discarded.at(-1)?.content).toBe("確認のあとに替わった本文");
});

it.each(["外部変更", "外部削除"] as const)(
  "通常保存の書込応答前に%sが届いても、決着まで終了確認を出さず、破棄して閉じるで誤失敗しない",
  async (event) => {
    const realSave = native.saveDocument;
    let markWrote!: () => void;
    const wrote = new Promise<void>((resolve) => {
      markWrote = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(native, "saveDocument").mockImplementationOnce(async (input) => {
      const written = await realSave(input);
      markWrote();
      await gate;
      return written;
    });

    const saving = documentService.save();
    try {
      await wrote;

      if (event === "外部変更") {
        externalWrite("/notes/a.md", "EXTERNAL_C");
        await documentService.handleExternalChange("/notes/a.md", await native.documentRevision("/notes/a.md"));
        expect(documentService.session?.saveState).toBe("conflict");
      } else {
        externalDelete("/notes/a.md");
        documentService.handleExternalDelete("/notes/a.md");
        expect(documentService.session?.saveState).toBe("missing");
      }

      let close!: Promise<boolean>;
      await act(async () => {
        close = requestClose();
        await Promise.resolve();
      });

      // 未確定書込が決着するまでは終了確認を出さない。
      expect(document.querySelector("dialog")?.open).not.toBe(true);

      await act(async () => {
        release();
        await saving;
      });

      expect(document.querySelector("dialog")?.open).toBe(true);
      expect(documentService.session?.text).toBe("書きかけの本文");

      await act(async () => {
        document.querySelector<HTMLButtonElement>("dialog button.discard")!.click();
      });

      expect(await close).toBe(true);
      expect(showToast).not.toHaveBeenCalled();
      expect(documentService.session).toBeNull();
      expect(recoveryState().discarded.at(-1)?.content).toBe("書きかけの本文");
      if (event === "外部変更") {
        expect((await native.readDocument("/notes/a.md")).content).toBe("EXTERNAL_C");
      }
    } finally {
      release();
      await saving;
    }
  },
);

it.each([
  ["外部変更", "名前を付けて保存"],
  ["外部変更", "破棄して閉じる"],
  ["外部削除", "名前を付けて保存"],
  ["外部削除", "破棄して閉じる"],
] as const)(
  "部分取り込みの書込応答前に%sが届いても、決着まで終了確認を出さず、決着後の本文で%sできる",
  async (event, action) => {
    externalWrite("/notes/a.md", "EXTERNAL_B");
    await documentService.handleExternalChange("/notes/a.md", await native.documentRevision("/notes/a.md"));
    const compare = (await documentService.openConflictCompare())!;
    expect(compare.mine).toBe("書きかけの本文");

    const realSave = native.saveDocument;
    let markWrote!: () => void;
    const wrote = new Promise<void>((resolve) => {
      markWrote = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(native, "saveDocument").mockImplementationOnce(async (input) => {
      const written = await realSave(input);
      markWrote();
      await gate;
      return written;
    });

    const deciding = documentService.decideConflict(compare.revision, { content: "PARTIAL_P" });
    try {
      await wrote;

      if (event === "外部変更") {
        externalWrite("/notes/a.md", "EXTERNAL_C");
        await documentService.handleExternalChange("/notes/a.md", await native.documentRevision("/notes/a.md"));
        expect(documentService.session?.saveState).toBe("conflict");
      } else {
        externalDelete("/notes/a.md");
        documentService.handleExternalDelete("/notes/a.md");
        expect(documentService.session?.saveState).toBe("missing");
      }
      expect(documentService.session?.text).toBe("書きかけの本文");

      let close!: Promise<boolean>;
      await act(async () => {
        close = requestClose();
        await Promise.resolve();
      });

      // 部分取り込みが決着する前に、古い本文の終了確認を出さない。
      expect(document.querySelector("dialog")?.open).not.toBe(true);

      await act(async () => {
        release();
        await deciding;
      });

      expect(document.querySelector("dialog")?.open).toBe(true);
      expect(documentService.session?.text).toBe("PARTIAL_P");

      if (action === "名前を付けて保存") {
        const copy = vi.spyOn(native, "saveMarkdownCopy").mockResolvedValueOnce(true);
        await act(async () => {
          document.querySelector<HTMLButtonElement>("dialog button:last-child")!.click();
        });
        expect(copy).toHaveBeenCalledWith({
          path: "/notes/a.md",
          content: "PARTIAL_P",
          lineEnding: "lf",
          hasBom: false,
        });
      } else {
        await act(async () => {
          document.querySelector<HTMLButtonElement>("dialog button.discard")!.click();
        });
      }

      expect(await close).toBe(true);
      expect(showToast).not.toHaveBeenCalled();
      expect(documentService.session).toBeNull();
      expect(recoveryState().discarded.map((r) => r.content)).toEqual(["書きかけの本文", "PARTIAL_P"]);
      if (event === "外部変更") {
        expect((await native.readDocument("/notes/a.md")).content).toBe("EXTERNAL_C");
      }
    } finally {
      release();
      await deciding;
    }
  },
);
