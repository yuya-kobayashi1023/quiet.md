// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { documentService } from "@/services/document-service";
import * as native from "@/services/native-bridge";
import { resetFallback } from "@/services/native-bridge/browser-fallback";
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

function Shell() {
  return useDocumentClose(cursor, showToast).closeDialog;
}

let requestClose: () => Promise<boolean>;
let unmount: () => void;

beforeEach(async () => {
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
