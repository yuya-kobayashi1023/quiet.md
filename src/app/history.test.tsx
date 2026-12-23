// @vitest-environment jsdom
/**
 * 変更履歴（ADR-037 §4、v0.3.0 PR6）の入口から戻すまでを、App を通して確かめる。
 * 比べる画面の差分は jsdom では Worker が無いので、1 フレーム後に UI thread で計算する経路になる。
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isolateHistory, undo } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import type { HistoryContent, HistoryTrigger } from "@/domain/document/types";
import { documentService } from "@/services/document-service";
import * as native from "@/services/native-bridge";
import * as historyBridge from "@/services/native-bridge/history";
import {
  externalDelete,
  externalWrite,
  recoveryState,
  resetFallback,
  seedHistory,
  seedRecovery,
  setFallbackSaveError,
  setHistoryFailure,
} from "@/services/native-bridge/browser-fallback";
import { settingsService } from "@/services/settings-service";
import { workspaceService } from "@/services/workspace-service";
import { App } from "./App";
import { appCommands, type AppCommandActions } from "./AppCommandPalette";
import { runFileAction, type SidebarActionDeps } from "./sidebar-actions";

// jsdom の Range には getClientRects が無く、CodeMirror の計測 rAF が未処理例外になる。
if (!("getClientRects" in Range.prototype)) {
  Object.defineProperty(Range.prototype, "getClientRects", {
    value: () => ({ length: 0, item: () => null, [Symbol.iterator]: [][Symbol.iterator] }),
  });
}

if (!("scrollIntoView" in Element.prototype)) {
  Object.defineProperty(Element.prototype, "scrollIntoView", { value() {} });
}

const PATH = "/notes/a.md";
const NOW_TEXT = "# A\n前\n今の一\n1\n2\n3\n4\n5\n6\n7\n8\n今の二\n後";
const OLD_TEXT = "# A\n前\n昔の一\n1\n2\n3\n4\n5\n6\n7\n8\n昔の二\n後";
const MINUTE = 60_000;

let host: HTMLDivElement;
let root: Root;

const tick = (ms = 10) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

async function until(check: () => boolean, label: string) {
  for (let i = 0; i < 100; i += 1) {
    if (check()) return;
    await tick();
  }
  throw new Error(`待ちきれなかった: ${label}`);
}

const button = (label: string) => {
  const found = [...host.querySelectorAll<HTMLButtonElement>(".compare button")].find((b) => b.textContent === label);
  if (!found) throw new Error(`ボタンが無い: ${label}`);
  return found;
};
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"][aria-label="変更履歴"]');
const rows = () => [...(dialog()?.querySelectorAll<HTMLElement>('[role="option"]') ?? [])];
const rowTexts = () => rows().map((r) => [...r.children].map((c) => c.textContent).join("|"));
const compare = () => host.querySelector<HTMLElement>(".compare");
const notice = () => host.querySelector(".compare-notice")?.textContent;
const hunks = () => [...host.querySelectorAll<HTMLElement>(".compare-hunk")];
const editorOf = () => EditorView.findFromDOM(host.querySelector<HTMLElement>(".pane .cm-editor")!)!;
const disk = () => native.readDocument(PATH);
const announced = () => [...host.querySelectorAll('.sr-only[role="status"]')].map((e) => e.textContent).join("");

async function click(el: HTMLElement) {
  await act(async () => {
    el.click();
  });
  await tick();
}

async function press(el: Element, key: string) {
  await act(async () => {
    el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
  await tick();
}

const seed = (minutesAgo: number, trigger: Exclude<HistoryTrigger, "discarded">, content: string, meta?: Partial<HistoryContent>) =>
  seedHistory(PATH, { at: Date.now() - minutesAgo * MINUTE, trigger, content, hasBom: false, lineEnding: "lf", ...meta });

async function openApp(text = NOW_TEXT) {
  externalWrite(PATH, text);
  await documentService.open(PATH);
  await act(async () => {
    root.render(<App />);
  });
  await tick();
}

/** Command Palette の「変更履歴…」から一覧を開く。 */
async function openList() {
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true }));
  });
  const entry = () => [...document.querySelectorAll<HTMLElement>(".palette-row")].find((r) => r.textContent === "変更履歴…");
  await until(() => entry() != null, "Command Palette の「変更履歴…」");
  await click(entry()!);
  await until(() => dialog()?.querySelector('[aria-busy="false"]') != null, "版の一覧");
}

async function openVersion(index = 0) {
  await openList();
  await click(rows()[index]!);
  await until(() => compare()?.querySelector('[data-status="ready"]') != null, "比べる画面");
  await tick();
}

async function typeInEditor(text: string) {
  await act(async () => {
    const view = editorOf();
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, annotations: isolateHistory.of("full") });
  });
}

describe("変更履歴（ADR-037）", () => {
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
    setFallbackSaveError(null);
    // 問題が残ったままだと close が文書を閉じられない。ディスクの内容を採って片付ける。
    externalWrite(PATH, "片付け");
    if (documentService.session?.saveState !== "clean") await documentService.reloadFromDisk();
    await documentService.close();
  });

  it("AC-S-7 AC-T-7: 版と破棄した本文が、いつ・きっかけ・字数の差つきで新しい順に並ぶ", async () => {
    await openApp();
    seed(3, "save", `${NOW_TEXT}ろく`);
    seed(8, "external", OLD_TEXT);
    // 「ディスクから再読込」で捨てた自分の本文は recovery/discarded/ から出てくる。
    seedRecovery(PATH, "捨てた本文");
    recoveryState().live[0]!.savedAt = Date.now() - 5 * MINUTE;
    await native.discardRecoverySnapshot(PATH);
    await openList();
    await until(() => rowTexts().every((t) => t.endsWith("字")), "字数の差");
    expect(rowTexts()).toEqual([
      "3 分前|保存|+2 / −0 字",
      expect.stringMatching(/^5 分前\|保存されなかった変更（破棄）\|\+\d+ \/ −\d+ 字$/),
      "8 分前|外で変更された版|+2 / −2 字",
    ]);

    await click(rows()[1]!);
    await until(() => compare() != null, "比べる画面");
    expect(compare()!.getAttribute("aria-label")).toBe("5 分前の版と比べています");
    await until(() => compare()!.textContent!.includes("捨てた本文"), "破棄した本文");
  });

  it("AC-S-7: 「変更履歴…」は文書を開いているときだけ Command Palette に出て、Sidebar の行からは開いてから出す", async () => {
    const labels = () => appCommands({} as AppCommandActions).map((c) => c.label);
    expect(labels()).not.toContain("変更履歴…");
    await documentService.open(PATH);
    expect(labels()).toContain("変更履歴…");

    const openHistory = vi.fn();
    const openDocument = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const deps = { openDocument, openHistory } as unknown as SidebarActionDeps;
    const doc = { path: PATH } as Parameters<typeof runFileAction>[2];
    await runFileAction(deps, "history", doc);
    expect(openHistory).not.toHaveBeenCalled();
    await runFileAction(deps, "history", doc);
    expect(openHistory).toHaveBeenCalledOnce();
  });

  it("AC-S-8: キーボードで選んだ版を読み取り専用で比べ、別の版へ移れ、Esc で何も変えずに閉じる", async () => {
    await openApp();
    seed(3, "save", NOW_TEXT);
    seed(8, "open", OLD_TEXT);
    await openList();
    const list = dialog()!.querySelector('[role="listbox"]')!;
    expect(document.activeElement).toBe(list);
    await press(list, "ArrowDown");
    await press(list, "Enter");
    await until(() => hunks().length === 2, "差分");
    expect(compare()!.getAttribute("aria-label")).toBe("8 分前の版と比べています");
    const view = EditorView.findFromDOM(compare()!.querySelector<HTMLElement>(".cm-editor")!)!;
    expect(view.state.readOnly).toBe(true);

    await click(button("別の版…"));
    expect(compare()).toBeNull();
    await until(() => rows().length === 2, "一覧へ戻る");
    await press(dialog()!.querySelector('[role="listbox"]')!, "Escape");
    expect(dialog()).toBeNull();
    expect(editorOf().state.doc.toString()).toBe(NOW_TEXT);
    expect(documentService.session!.saveState).toBe("clean");
    expect((await disk()).content).toBe(NOW_TEXT);
  });

  it("AC-S-5 AC-S-9 AC-R-6: 今の内容を残してから 1 回の変更として戻し、BOM と改行コードも版の値で保存する", async () => {
    await openApp();
    seed(3, "save", OLD_TEXT, { hasBom: true, lineEnding: "crlf" });
    await openVersion();
    expect((await disk()).content).toBe(NOW_TEXT);
    await click(button("この版に戻す"));
    await until(() => compare() == null, "比べる画面が閉じる");

    expect(editorOf().state.doc.toString()).toBe(OLD_TEXT);
    expect(documentService.session).toMatchObject({ text: OLD_TEXT, saveState: "dirty" });
    expect(announced()).toContain("3 分前の版に戻しました");
    expect(host.querySelector(".toast")).toBeNull();
    const { entries } = await historyBridge.listHistory(PATH);
    expect(entries[0]!.trigger).toBe("restore");
    expect((await historyBridge.readHistoryVersion(PATH, entries[0]!.id)).content).toBe(NOW_TEXT);

    await act(() => documentService.flush());
    expect(await disk()).toMatchObject({ content: OLD_TEXT, hasBom: true, lineEnding: "crlf" });
    await act(async () => {
      undo(editorOf());
    });
    expect(documentService.session!.text).toBe(NOW_TEXT);
  });

  it("AC-S-9: 文字が同じで BOM・改行コードだけ違う版も、戻すと保存される", async () => {
    await openApp();
    seed(3, "save", NOW_TEXT, { hasBom: true, lineEnding: "crlf" });
    seed(5, "save", NOW_TEXT);
    await openVersion(1);
    expect(button("この版に戻す").disabled).toBe(true);
    await click(button("別の版…"));
    await until(() => rows().length === 2, "一覧へ戻る");
    await click(rows()[0]!);
    await until(() => notice() === "文字は同じで、BOM か改行コードだけが違います", "違いの理由");
    await click(button("この版に戻す"));
    await until(() => compare() == null, "比べる画面が閉じる");
    expect(documentService.session!.saveState).toBe("dirty");
    await act(() => documentService.flush());
    expect(await disk()).toMatchObject({ content: NOW_TEXT, hasBom: true, lineEnding: "crlf" });
  });

  it("AC-S-9 AC-S-12: 今の内容を履歴に残せなければ戻さず、理由を見出しに出す", async () => {
    await openApp();
    seed(3, "save", OLD_TEXT);
    setHistoryFailure({ restore: true });
    await openVersion();
    await click(button("この版に戻す"));
    await until(() => notice() != null, "理由");
    expect(notice()).toBe("今の内容を履歴に残せないため戻せません");
    expect(documentService.session).toMatchObject({ text: NOW_TEXT, saveState: "clean" });
    expect(editorOf().state.doc.toString()).toBe(NOW_TEXT);
    expect((await disk()).content).toBe(NOW_TEXT);
  });

  it("AC-S-9: 今の内容を残しているあいだに閉じたら戻さない", async () => {
    await openApp();
    seed(3, "save", OLD_TEXT);
    await openVersion();
    let finish!: () => void;
    vi.spyOn(historyBridge, "keepRestoreVersion").mockReturnValue(new Promise<void>((resolve) => (finish = resolve)));
    await click(button("この版に戻す"));
    await press(compare()!, "Escape");
    expect(compare()).toBeNull();
    await act(async () => finish());
    await tick();
    expect(documentService.session).toMatchObject({ text: NOW_TEXT, saveState: "clean" });
  });

  it("AC-S-9: 今の内容を残しているあいだに外で変わったら、その内容を戻す相手にしない", async () => {
    await openApp();
    seed(3, "save", OLD_TEXT);
    await openVersion();
    let finish!: () => void;
    vi.spyOn(historyBridge, "keepRestoreVersion").mockReturnValue(new Promise<void>((resolve) => (finish = resolve)));
    await click(button("この版に戻す"));
    await act(async () => {
      externalWrite(PATH, "外の本文");
      await documentService.handleExternalChange(PATH, await native.documentRevision(PATH));
      finish();
    });
    await until(() => notice() === "今の内容が変わったため、比べ直しました。", "比べ直し");
    expect(documentService.session).toMatchObject({ text: "外の本文", saveState: "clean" });
    expect((await disk()).content).toBe("外の本文");
  });

  it("AC-S-10: 選んだかたまりだけを戻し、BOM と改行コードは今のまま。残せなければ戻さない", async () => {
    await openApp();
    seed(3, "save", OLD_TEXT, { hasBom: true, lineEnding: "crlf" });
    setHistoryFailure({ restore: true });
    await openVersion();
    expect(host.querySelector(".compare-actions")!.textContent).not.toContain("選んだ部分を戻す");
    await click(hunks()[1]!.querySelector("button")!);
    expect(hunks().map((h) => h.querySelector(".compare-hunk-state")!.textContent)).toEqual([
      "今の内容のまま",
      "この版の内容に戻す",
    ]);
    await click(button("選んだ部分を戻す"));
    await until(() => notice() === "今の内容を履歴に残せないため戻せません", "理由");
    expect(documentService.session!.text).toBe(NOW_TEXT);

    setHistoryFailure({});
    await click(button("選んだ部分を戻す"));
    await until(() => compare() == null, "比べる画面が閉じる");
    const mixed = NOW_TEXT.replace("今の二", "昔の二");
    expect(editorOf().state.doc.toString()).toBe(mixed);
    expect((await historyBridge.listHistory(PATH)).entries[0]!.trigger).toBe("restore");
    await act(() => documentService.flush());
    expect(await disk()).toMatchObject({ content: mixed, hasBom: false, lineEnding: "lf" });
  });

  it.each([
    [
      "conflict",
      async () => {
        await typeInEditor("自分");
        externalWrite(PATH, "外");
        await documentService.handleExternalChange(PATH, await native.documentRevision(PATH));
      },
    ],
    [
      "missing",
      async () => {
        externalDelete(PATH);
        documentService.handleExternalDelete(PATH);
      },
    ],
    [
      "save_error",
      async () => {
        await typeInEditor("自分");
        setFallbackSaveError("PERMISSION_DENIED");
        await documentService.save();
      },
    ],
  ])("AC-S-11: %s の間は比べられるが戻せず、理由を出す", async (state, make) => {
    await openApp();
    seed(3, "save", OLD_TEXT);
    await act(make);
    expect(documentService.session!.saveState).toBe(state);
    await openVersion();
    expect(notice()).toBe("今の問題を解いてから戻せます");
    expect(button("この版に戻す").disabled).toBe(true);
    for (const hunk of hunks()) expect(hunk.querySelector("button")!.disabled).toBe(true);
    await click(button("閉じる（Esc）"));
  });

  it("AC-S-11: dirty の間に戻すときは先に保存し、保存できなければ戻さない", async () => {
    await openApp();
    seed(3, "save", OLD_TEXT);
    await typeInEditor(`${NOW_TEXT}追記`);
    await openVersion();
    setFallbackSaveError("PERMISSION_DENIED");
    await click(button("この版に戻す"));
    await until(() => notice() === "今の問題を解いてから戻せます", "理由");
    expect(documentService.session).toMatchObject({ text: `${NOW_TEXT}追記`, saveState: "save_error" });
    expect((await historyBridge.listHistory(PATH)).entries.map((e) => e.trigger)).toEqual(["save"]);

    setFallbackSaveError(null);
    await act(() => documentService.save());
    await click(button("この版に戻す"));
    await until(() => compare() == null, "比べる画面が閉じる");
    const [kept] = (await historyBridge.listHistory(PATH)).entries;
    expect((await historyBridge.readHistoryVersion(PATH, kept!.id)).content).toBe(`${NOW_TEXT}追記`);
  });

  it("AC-S-12: 残せなかった版・読めない版は一覧の先頭にだけ出し、ほかの版は開ける", async () => {
    await openApp();
    seed(3, "save", OLD_TEXT);
    seed(8, "open", OLD_TEXT);
    setHistoryFailure({ incomplete: true });
    const read = historyBridge.readHistoryVersion;
    vi.spyOn(historyBridge, "readHistoryVersion").mockImplementation(async (path, id) => {
      if (id === "version-0") throw new Error("読めない");
      return read(path, id);
    });
    await openList();
    const messages = () => [...dialog()!.querySelectorAll(".history-message p")].map((m) => m.textContent);
    expect(messages()).toEqual(["一部の版を残せませんでした"]);
    await click(rows()[0]!);
    expect(messages()).toEqual(["この版を読み込めませんでした", "一部の版を残せませんでした"]);
    expect(host.querySelector(".banner, .toast")).toBeNull();
    await click(rows()[1]!);
    await until(() => hunks().length === 2, "ほかの版");
  });

  it("Read モードでも戻せ、Front Matter も版の内容になる", async () => {
    await openApp("---\ntitle: 今\n---\n本文");
    seed(3, "save", "---\ntitle: 昔\n---\n昔の本文");
    await act(async () => settingsService.update({ viewMode: "read" }));
    await openVersion();
    await click(button("この版に戻す"));
    await until(() => compare() == null, "比べる画面が閉じる");
    expect(documentService.session!.text).toBe("---\ntitle: 昔\n---\n昔の本文");
    await act(async () => settingsService.update({ viewMode: "write" }));
    await tick();
    await typeInEditor("書き足した本文");
    expect(documentService.session!.text).toBe("---\ntitle: 昔\n---\n書き足した本文");
  });
});
