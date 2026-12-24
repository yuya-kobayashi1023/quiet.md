// @vitest-environment jsdom
/**
 * 変更履歴（ADR-037 §4、v0.3.0 PR6）の入口から戻すまでを、App を通して確かめる。
 * 比べる画面の差分は jsdom では Worker が無いので、1 フレーム後に UI thread で計算する経路になる。
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isolateHistory, redo, undo } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import type { HistoryContent, HistoryTrigger } from "@/domain/document/types";
import { documentService } from "@/services/document-service";
import * as native from "@/services/native-bridge";
import * as historyBridge from "@/services/native-bridge/history";
import * as computeModule from "@/features/compare/compute-compare";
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

/** Front Matter の「メタデータ」を開き、Fields か Raw に切り替える。 */
async function openMetadata(mode: "Fields" | "Raw") {
  const summary = () => host.querySelector<HTMLElement>('[aria-label="メタデータ"]');
  await until(() => summary() != null, "メタデータ");
  if (summary()!.getAttribute("aria-expanded") !== "true") await click(summary()!);
  await click([...host.querySelectorAll<HTMLElement>('[role="tab"]')].find((t) => t.textContent === mode)!);
}

/** React の入力欄に値を入れる（利用者の入力と同じ input イベント）。 */
async function setValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await tick();
}

const rawInput = () => host.querySelector<HTMLTextAreaElement>('textarea[aria-label="YAML front matter"]')!;
const fieldInput = (key: string) =>
  [...host.querySelectorAll<HTMLElement>(".metadata-field")]
    .find((f) => f.querySelector(".metadata-key")?.textContent === key)!
    .querySelector<HTMLInputElement>("input")!;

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

  it("AC-S-7: 「変更履歴…」は文書を開いているときだけ Command Palette に出て、Sidebar の今開いていない行からは開いてから出す", async () => {
    const labels = () => appCommands({} as AppCommandActions).map((c) => c.label);
    expect(labels()).not.toContain("変更履歴…");
    await documentService.open(PATH);
    expect(labels()).toContain("変更履歴…");

    const openHistory = vi.fn();
    const openDocument = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const deps = { openDocument, openHistory } as unknown as SidebarActionDeps;
    // 今開いていない行は、開けたときだけ一覧を出す。
    const doc = { path: "/notes/b.md" } as Parameters<typeof runFileAction>[2];
    await runFileAction(deps, "history", doc);
    expect(openHistory).not.toHaveBeenCalled();
    await runFileAction(deps, "history", doc);
    expect(openHistory).toHaveBeenCalledOnce();
    expect(openDocument).toHaveBeenCalledTimes(2);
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
    await until(() => !button("この版に戻す").disabled, "比べ終わる");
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
  it.each([
    ["dirty", async () => typeInEditor("自分の未保存稿")],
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
  ])("AC-S-7: 自動保存オフで Sidebar の今開いている行（%s）から開いても、原本に書かずに一覧を開く", async (state, make) => {
    settingsService.update({ autosave: false });
    documentService.setAutosave(false);
    await openApp();
    await act(make);
    expect(documentService.session!.saveState).toBe(state);
    const before = await disk().then((d) => d.content, () => null);
    const text = documentService.session!.text;
    setFallbackSaveError(null);

    const openHistory = vi.fn();
    // App の openDocument と同じく、文書を開く経路（先に保存する）を通す。
    const deps = {
      openDocument: (doc: { path: string }) => documentService.open(doc.path),
      openHistory,
      showToast: vi.fn(),
    } as unknown as SidebarActionDeps;
    await act(() => runFileAction(deps, "history", { path: PATH } as Parameters<typeof runFileAction>[2]));
    expect(openHistory).toHaveBeenCalledOnce();
    expect(documentService.session).toMatchObject({ text, saveState: state });
    expect(await disk().then((d) => d.content, () => null)).toBe(before);
    documentService.setAutosave(true);
  });

  it("AC-S-7: 自動保存オフで Sidebar の今開いている行（recovered）から開いても、復元した本文を原本に書かない", async () => {
    documentService.setAutosave(false);
    await documentService.close();
    seedRecovery(PATH, "復元した本文");
    await openApp();
    expect(documentService.session!.saveState).toBe("recovered");
    const openHistory = vi.fn();
    const deps = {
      openDocument: (doc: { path: string }) => documentService.open(doc.path),
      openHistory,
      showToast: vi.fn(),
    } as unknown as SidebarActionDeps;
    await act(() => runFileAction(deps, "history", { path: PATH } as Parameters<typeof runFileAction>[2]));
    expect(openHistory).toHaveBeenCalledOnce();
    expect(documentService.session!.saveState).toBe("recovered");
    expect((await disk()).content).toBe(NOW_TEXT);
    documentService.setAutosave(true);
  });

  it.each([
    ["計算中", () => new Promise<never>(() => {})],
    ["計算に失敗", () => Promise.reject(new Error("比べられない"))],
  ])("AC-S-9: 比べる画面が%sでも、文字も BOM も改行コードも同じ版は戻せない", async (_label, compute) => {
    await openApp();
    seed(3, "save", NOW_TEXT);
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(computeModule, "computeCompare").mockImplementation(compute);
    await openList();
    await click(rows()[0]!);
    await until(() => compare() != null, "比べる画面");
    await tick();
    expect(button("この版に戻す").disabled).toBe(true);
  });

  it("AC-S-9: 比べる画面の計算が終わるまでは、違う版でも戻せない", async () => {
    await openApp();
    seed(3, "save", OLD_TEXT);
    vi.spyOn(computeModule, "computeCompare").mockImplementation(() => new Promise<never>(() => {}));
    await openList();
    await click(rows()[0]!);
    await until(() => compare() != null, "比べる画面");
    await tick();
    expect(button("この版に戻す").disabled).toBe(true);
  });

  it("AC-S-7: 一覧を開いているあいだに外で変わったら、字数の差を新しい内容で求め直す", async () => {
    await openApp();
    seed(3, "save", `${NOW_TEXT}ろく`);
    await openList();
    await until(() => rowTexts()[0]!.endsWith("字"), "字数の差");
    expect(rowTexts()[0]).toBe("3 分前|保存|+2 / −0 字");
    await act(async () => {
      externalWrite(PATH, `${NOW_TEXT}ろくなな`);
      await documentService.handleExternalChange(PATH, await native.documentRevision(PATH));
    });
    await until(() => rowTexts()[0] === "3 分前|保存|+0 / −2 字", "求め直した字数の差");
  });

  it("AC-S-7: 保存済みの内容がバイト数で 1 MB を超えたら字数の差を求めない", async () => {
    // 字数は 1 MB 未満でも、UTF-8 では 1 MB を超える。
    const big = "あ".repeat(400_000);
    await openApp(big);
    seed(3, "save", `${big}い`);
    const read = vi.spyOn(historyBridge, "readHistoryVersion");
    await openList();
    await tick(50);
    expect(rowTexts()).toEqual(["3 分前|保存|"]);
    expect(read).not.toHaveBeenCalled();
  });

  describe("AC-S-9: Front Matter を戻したあとの Undo / Redo", () => {
    const NOW_FM = "---\ntitle: 今\n---\n";
    const OLD_FM = "---\ntitle: 昔\nunknown_key: 残す\n---\n";

    it("Front Matter だけ違う版に戻して Undo すると、Front Matter だけが今に戻り、直前の本文入力は消えない", async () => {
      await openApp(`${NOW_FM}本文`);
      seed(3, "save", `${OLD_FM}本文と追記`);
      await typeInEditor("本文と追記");
      await act(() => documentService.flush());
      await openVersion();
      await click(button("この版に戻す"));
      await until(() => compare() == null, "比べる画面が閉じる");
      expect(documentService.session!.text).toBe(`${OLD_FM}本文と追記`);

      await act(async () => {
        undo(editorOf());
      });
      expect(editorOf().state.doc.toString()).toBe("本文と追記");
      expect(documentService.session!.text).toBe(`${NOW_FM}本文と追記`);
      await act(async () => {
        redo(editorOf());
      });
      expect(editorOf().state.doc.toString()).toBe("本文と追記");
      expect(documentService.session!.text).toBe(`${OLD_FM}本文と追記`);
      await act(() => documentService.flush());
      expect((await disk()).content).toBe(`${OLD_FM}本文と追記`);
    });

    it("Front Matter と本文の両方が違う版に戻して Undo すると、両方が今の内容に戻る", async () => {
      await openApp(`${NOW_FM}今の本文`);
      seed(3, "save", `${OLD_FM}昔の本文`);
      await openVersion();
      await click(button("この版に戻す"));
      await until(() => compare() == null, "比べる画面が閉じる");
      await act(async () => {
        undo(editorOf());
      });
      expect(editorOf().state.doc.toString()).toBe("今の本文");
      expect(documentService.session!.text).toBe(`${NOW_FM}今の本文`);
      await act(async () => {
        redo(editorOf());
      });
      expect(documentService.session!.text).toBe(`${OLD_FM}昔の本文`);
      await act(() => documentService.flush());
      expect((await disk()).content).toBe(`${OLD_FM}昔の本文`);
    });

    it("Front Matter のかたまりだけを選んで戻し、Undo すると Front Matter が今に戻る", async () => {
      await openApp(`${NOW_FM}今の本文`);
      seed(3, "save", `${OLD_FM}昔の本文`);
      await openVersion();
      expect(hunks()).toHaveLength(2);
      await click(hunks()[0]!.querySelector("button")!);
      await click(button("選んだ部分を戻す"));
      await until(() => compare() == null, "比べる画面が閉じる");
      expect(documentService.session!.text).toBe(`${OLD_FM}今の本文`);
      await act(async () => {
        undo(editorOf());
      });
      expect(documentService.session!.text).toBe(`${NOW_FM}今の本文`);
      await act(async () => {
        redo(editorOf());
      });
      expect(documentService.session!.text).toBe(`${OLD_FM}今の本文`);
    });
  });

  describe("AC-S-9: 戻したあとに足したメタデータは、本文での Undo / Redo で消えない", () => {
    const KEEP = "---\ncustom: keep\n---\nbefore";
    const OLD = "---\ncustom: old\n---\nbefore";
    const ADDED = "---\ncustom: old\nreviewer: alice # keep me\n---\nbefore";
    const save = () => act(() => documentService.flush());
    const step = (command: typeof undo) =>
      act(async () => {
        command(editorOf());
      });
    const addReviewer = async () => {
      await openMetadata("Raw");
      await setValue(rawInput(), `${rawInput().value.replace(/\n?$/, "\n")}reviewer: alice # keep me`);
    };

    async function restore(now = KEEP, old = OLD) {
      await openApp(now);
      seed(3, "save", old);
      await openVersion();
      await click(button("この版に戻す"));
      await until(() => compare() == null, "比べる画面が閉じる");
      await save();
      expect((await disk()).content).toBe(old);
    }

    it("Raw で足して保存したあと本文で Undo すると、足したキーとコメントだけが戻り、次の Undo で戻した版が戻る", async () => {
      await restore();
      await addReviewer();
      await save();
      expect((await disk()).content).toBe(ADDED);

      await step(undo);
      await save();
      expect((await disk()).content).toBe(OLD);
      await step(undo);
      await save();
      expect((await disk()).content).toBe(KEEP);
      await step(redo);
      await step(redo);
      await save();
      expect((await disk()).content).toBe(ADDED);
    });

    it("Undo のあとに Raw で足すと、古い Redo は効かず、足したキーが保存に残る", async () => {
      await restore();
      await step(undo);
      await save();
      expect((await disk()).content).toBe(KEEP);
      await addReviewer();
      await save();
      const added = "---\ncustom: keep\nreviewer: alice # keep me\n---\nbefore";
      expect((await disk()).content).toBe(added);

      await step(redo);
      await save();
      expect((await disk()).content).toBe(added);
    });

    it("Fields で替えたあと本文で Undo すると、Fields の変更だけが戻る", async () => {
      await restore();
      await openMetadata("Fields");
      await setValue(fieldInput("status"), "draft");
      await save();
      const edited = (await disk()).content;
      expect(edited).toContain("status: draft");
      expect(edited).toContain("custom: old");

      await step(undo);
      await save();
      expect((await disk()).content).toBe(OLD);
      await step(redo);
      await save();
      expect((await disk()).content).toBe(edited);
    });

    it("初回の復元が BOM・改行コードだけでも、Raw で足したあとの Undo / Redo は足したキーだけに効く", async () => {
      await openApp(KEEP);
      await act(async () => {
        const view = editorOf();
        view.dispatch({ changes: { from: view.state.doc.length, insert: " typed" } });
      });
      await save();
      const typed = `${KEEP} typed`;
      expect((await disk()).content).toBe(typed);
      seed(3, "save", typed, { hasBom: true, lineEnding: "crlf" });
      await openVersion();
      await click(button("この版に戻す"));
      await until(() => compare() == null, "比べる画面が閉じる");
      await save();
      const format = { hasBom: true, lineEnding: "crlf" };
      expect(await disk()).toMatchObject({ content: typed, ...format });

      await addReviewer();
      await save();
      const added = "---\ncustom: keep\nreviewer: alice # keep me\n---\nbefore typed";
      expect((await disk()).content).toBe(added);
      await step(undo);
      await save();
      expect(await disk()).toMatchObject({ content: typed, ...format });
      await step(redo);
      await save();
      expect(await disk()).toMatchObject({ content: added, ...format });
      await step(undo);
      await step(undo);
      await save();
      expect((await disk()).content).toBe(KEEP);
    });

    it("戻したあと Raw を空にして保存しても、本文での Undo は空にした変更だけを戻す", async () => {
      await restore();
      await typeInEditor("before typed");
      await openMetadata("Raw");
      await setValue(rawInput(), "");
      await save();
      expect((await disk()).content).toBe("---\n\n---\nbefore typed");

      await step(undo);
      await save();
      expect((await disk()).content).toBe("---\ncustom: old\n---\nbefore typed");
      await step(redo);
      await save();
      expect((await disk()).content).toBe("---\n\n---\nbefore typed");
    });

    it("2 回目の復元のあとに Raw で足しても、Undo は足したキー・2 回目・1 回目の順に 1 つずつ戻る", async () => {
      await restore();
      const second = "---\ncustom: second\n---\nbefore and more";
      seed(1, "save", second);
      // 一番上は 1 回目の復元の前に残した restore の版。
      await openList();
      await click(rows().find((r) => r.textContent?.startsWith("1 分前"))!);
      await until(() => compare()?.querySelector('[data-status="ready"]') != null, "比べる画面");
      await click(button("この版に戻す"));
      await until(() => compare() == null, "比べる画面が閉じる");
      await save();
      expect((await disk()).content).toBe(second);
      await addReviewer();
      await save();
      expect((await disk()).content).toBe("---\ncustom: second\nreviewer: alice # keep me\n---\nbefore and more");

      await step(undo);
      await save();
      expect((await disk()).content).toBe(second);
      await step(undo);
      await save();
      expect((await disk()).content).toBe(OLD);
      await step(undo);
      await save();
      expect((await disk()).content).toBe(KEEP);
    });

    it("Front Matter の無い版に戻してから「Metadata を追加」して Raw で足しても、Undo は 1 つずつ戻る", async () => {
      await restore(KEEP, "plain body");
      await click(host.querySelector<HTMLElement>('[aria-label="その他"]')!);
      const entry = () =>
        [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((e) => e.textContent === "Metadata を追加");
      await until(() => entry() != null, "Metadata を追加");
      await click(entry()!);
      await save();
      const added = (await disk()).content;
      expect(added).toMatch(/^---\ntags: \[\]\nstatus: draft\ncreated: .+\n---\n\nplain body$/);
      await addReviewer();
      await save();
      expect((await disk()).content).toBe(added.replace("\n---\n\n", "\nreviewer: alice # keep me\n---\n\n"));

      await step(undo);
      await save();
      expect((await disk()).content).toBe(added);
      await step(undo);
      await save();
      expect((await disk()).content).toBe("plain body");
      await step(undo);
      await save();
      expect((await disk()).content).toBe(KEEP);
    });

    it("かたまりを選んで戻したあとも、Raw で足したキーは本文での Undo で巻き込まれない", async () => {
      await openApp(`${KEEP}\n今の本文`);
      seed(3, "save", `${OLD}\n昔の本文`);
      await openVersion();
      await click(hunks()[0]!.querySelector("button")!);
      await click(button("選んだ部分を戻す"));
      await until(() => compare() == null, "比べる画面が閉じる");
      await addReviewer();
      await save();
      expect((await disk()).content).toBe(`${ADDED}\n今の本文`);

      await step(undo);
      await save();
      expect((await disk()).content).toBe(`${OLD}\n今の本文`);
    });

    it("本文も違う版を戻したあと Raw で足して Undo を重ねると、本文と Front Matter は一緒に戻る", async () => {
      await restore(`${KEEP}\n今の本文`, `${OLD}\n昔の本文`);
      await addReviewer();
      await save();
      expect((await disk()).content).toBe(`${ADDED}\n昔の本文`);

      await step(undo);
      await save();
      expect((await disk()).content).toBe(`${OLD}\n昔の本文`);
      await step(undo);
      await save();
      expect((await disk()).content).toBe(`${KEEP}\n今の本文`);
    });
  });

  describe("AC-S-9: 「Metadata を追加」で新設したあとの変更も、本文での Undo / Redo で飛び越えない", () => {
    const save = () => act(() => documentService.flush());
    const saved = async () => {
      await save();
      return (await disk()).content;
    };
    const step = (command: typeof undo) =>
      act(async () => {
        command(editorOf());
      });
    const append = (text: string) =>
      act(async () => {
        const view = editorOf();
        view.dispatch({ changes: { from: view.state.doc.length, insert: text }, annotations: isolateHistory.of("full") });
      });
    const addMetadata = async () => {
      await click(host.querySelector<HTMLElement>('[aria-label="その他"]')!);
      const entry = () =>
        [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((e) => e.textContent === "Metadata を追加");
      await until(() => entry() != null, "Metadata を追加");
      await click(entry()!);
    };
    const addReviewer = async () => {
      await openMetadata("Raw");
      await setValue(rawInput(), `${rawInput().value}\nreviewer: alice # keep me`);
    };
    const restoreVersion = async (old: string) => {
      seed(3, "save", old);
      await openVersion();
      await click(button("この版に戻す"));
      await until(() => compare() == null, "比べる画面が閉じる");
      expect(await saved()).toBe(old);
    };

    it("戻した版を Undo してから新設して Raw で足すと、古い Redo は効かず、本文と足したキーが残る", async () => {
      await openApp("my body");
      await append(" typed");
      await save();
      await restoreVersion("---\ncustom: old\n---\npast body");
      await step(undo);
      expect(await saved()).toBe("my body typed");

      await addMetadata();
      await addReviewer();
      const added = await saved();
      expect(added).toMatch(/^---\ntags: \[\]\n[^]*\nreviewer: alice # keep me\n---\n\nmy body typed$/);

      await step(redo);
      expect(await saved()).toBe(added);
    });

    it("Undo は Raw の編集・新設・本文の入力の順に 1 つずつ戻り、Redo で同じ順にやり直せる", async () => {
      await openApp("---\ncustom: keep\n---\nmy body");
      await restoreVersion("past body");
      await append(" typed");
      await save();
      await addMetadata();
      const created = await saved();
      expect(created).toMatch(/\n---\n\npast body typed$/);
      await addReviewer();
      const added = await saved();
      expect(added).toContain("reviewer: alice # keep me");

      const states = [created, "past body typed", "past body"];
      for (const state of states) {
        await step(undo);
        expect(await saved()).toBe(state);
      }
      for (const state of ["past body typed", created, added]) {
        await step(redo);
        expect(await saved()).toBe(state);
      }
    });

    it("版を戻していない文書でも、新設した空行は本文の続きを打っても消えず、カーソルは同じ文字の前に残る", async () => {
      await openApp("my body");
      await addMetadata();
      const created = await saved();
      expect(created).toMatch(/\n---\n\nmy body$/);
      expect(editorOf().state.doc.toString()).toBe("\nmy body");
      expect(editorOf().state.selection.main.head).toBe(1);
      await append(" typed");
      expect(await saved()).toBe(`${created} typed`);
      await step(undo);
      await step(undo);
      expect(await saved()).toBe("my body");
    });

    it("Raw に閉じフェンスを書いて本文との境目が動いても、Undo で元に戻り、本文の入力で消えない", async () => {
      await openApp("---\ncustom: keep\n---\nmy body");
      await restoreVersion("---\ncustom: old\n---\nmy body");
      await openMetadata("Raw");
      await setValue(rawInput(), "custom: old\n---\nmoved");
      const moved = "---\ncustom: old\n---\nmoved\n---\nmy body";
      expect(await saved()).toBe(moved);
      await append(" typed");
      expect(await saved()).toBe(`${moved} typed`);
      await step(undo);
      await step(undo);
      expect(await saved()).toBe("---\ncustom: old\n---\nmy body");
    });
  });

  it("AC-S-5: CRLF と LF が混ざった版は、全体を戻さず（バイト列を書き換えない）、かたまりは戻せる", async () => {
    await openApp();
    seed(3, "save", OLD_TEXT, { hasBom: true, lineEnding: "crlf", mixedLineEndings: true });
    await openVersion();
    expect(notice()).toBe("この版は改行コードが混ざっているため、全体は戻せません。かたまりを選べば戻せます");
    expect(button("この版に戻す").disabled).toBe(true);
    await click(hunks()[1]!.querySelector("button")!);
    await click(button("選んだ部分を戻す"));
    await until(() => compare() == null, "比べる画面が閉じる");
    await act(() => documentService.flush());
    expect(await disk()).toMatchObject({ content: NOW_TEXT.replace("今の二", "昔の二"), hasBom: false, lineEnding: "lf" });
  });

  it("AC-S-5: 改行コードの混ざり方だけが違う版では、選べるかたまりが無いので、全体を戻せない理由だけを示す", async () => {
    await openApp();
    seed(3, "save", NOW_TEXT, { lineEnding: "crlf", mixedLineEndings: true });
    await openVersion();
    expect(hunks()).toHaveLength(0);
    expect(notice()).toBe("この版は改行コードが混ざっているため、全体は戻せません");
    expect(button("この版に戻す").disabled).toBe(true);
  });

  it.each([
    ["差分が無くなったら理由だけを", OLD_TEXT, ""],
    ["差分が残れば部分の案内も", NOW_TEXT.replace("今の一", "昔の一"), "。かたまりを選べば戻せます"],
  ])("AC-S-5: 混ざった版を開いたまま外で変わって比べ直しても、%s併記する", async (_, outside, guide) => {
    await openApp();
    seed(3, "save", OLD_TEXT, { lineEnding: "crlf", mixedLineEndings: true });
    await openVersion();
    externalWrite(PATH, outside);
    await act(async () => documentService.handleExternalChange(PATH, await native.documentRevision(PATH)));
    const expected = `今の内容が変わったため、比べ直しました。この版は改行コードが混ざっているため、全体は戻せません${guide}`;
    await until(() => notice() === expected, "知らせと理由");
    await tick(50);
    expect(notice()).toBe(expected);
    expect(hunks()).toHaveLength(guide ? 1 : 0);
    expect(button("この版に戻す").disabled).toBe(true);
  });

  it("AC-S-5: ブラウザ版でも、戻す前に残した版に BOM と改行コードが記録される", async () => {
    await openApp();
    seed(3, "save", OLD_TEXT, { hasBom: true, lineEnding: "crlf" });
    await openVersion();
    await click(button("この版に戻す"));
    await until(() => compare() == null, "比べる画面が閉じる");
    await act(() => documentService.flush());
    const revision = documentService.session!.revision!;
    await historyBridge.keepRestoreVersion(PATH, revision);
    const { entries } = await historyBridge.listHistory(PATH);
    expect(await historyBridge.readHistoryVersion(PATH, entries[0]!.id)).toEqual({
      content: OLD_TEXT,
      hasBom: true,
      lineEnding: "crlf",
      mixedLineEndings: false,
    });
  });
  describe("AC-G-11 AC-G-12: 閉じフェンスで終わる Front Matter だけの文書も、本文を書いて保存すると YAML が残る（#128 #129）", () => {
    const BARE = "---\ncustom: old # keep me\n---";
    const save = () => act(() => documentService.flush());
    const saved = async () => {
      await save();
      return (await disk()).content;
    };
    const step = (command: typeof undo) =>
      act(async () => {
        command(editorOf());
      });
    const append = (text: string) =>
      act(async () => {
        const view = editorOf();
        view.dispatch({ changes: { from: view.state.doc.length, insert: text }, annotations: isolateHistory.of("full") });
      });

    it.each([
      ["---", BARE],
      ["...", "---\ncustom: old # keep me\n..."],
    ])("閉じフェンスが %s の文書を開いて a・保存・b・保存すると、YAML とコメントが残る", async (_fence, bare) => {
      await openApp(bare);
      expect(editorOf().state.doc.toString()).toBe("");
      await append("a");
      expect(await saved()).toBe(`${bare}\na`);
      await append("b");
      expect(await saved()).toBe(`${bare}\nab`);
      await openMetadata("Raw");
      expect(rawInput().value).toBe("custom: old # keep me");
    });

    it("書かずに保存しても、開いた原文のまま変えない", async () => {
      await openApp(BARE);
      await act(() => documentService.save());
      expect((await disk()).content).toBe(BARE);
      expect(documentService.session!.saveState).toBe("clean");
    });

    it("閉じフェンスで終わる版に全体を戻してから a・保存・b・保存しても、YAML が残る", async () => {
      await openApp("今の本文");
      seed(3, "save", BARE);
      await openVersion();
      await click(button("この版に戻す"));
      await until(() => compare() == null, "比べる画面が閉じる");
      expect(await saved()).toBe(BARE);
      await append("a");
      expect(await saved()).toBe(`${BARE}\na`);
      await append("b");
      expect(await saved()).toBe(`${BARE}\nab`);
    });

    it("Undo で本文を空に戻しても YAML は残り、続けて書いても閉じフェンスとつながらない", async () => {
      await openApp(BARE);
      await append("a");
      await append("b");
      expect(await saved()).toBe(`${BARE}\nab`);
      await step(undo);
      expect(await saved()).toBe(`${BARE}\na`);
      await step(undo);
      // 補った改行は Front Matter の側に残る。閉じフェンスのあとの改行だけの違いで、YAML は変わらない。
      expect(await saved()).toBe(`${BARE}\n`);
      await append("c");
      expect(await saved()).toBe(`${BARE}\nc`);
      await step(undo);
      await step(redo);
      expect(await saved()).toBe(`${BARE}\nc`);
      await openMetadata("Raw");
      expect(rawInput().value).toBe("custom: old # keep me");
    });

    it("Raw で足したあとも、本文の入力と Undo で YAML を失わない", async () => {
      await openApp(BARE);
      await openMetadata("Raw");
      await setValue(rawInput(), `${rawInput().value}\nreviewer: alice`);
      expect(await saved()).toBe("---\ncustom: old # keep me\nreviewer: alice\n---\n");
      await append("a");
      expect(await saved()).toBe("---\ncustom: old # keep me\nreviewer: alice\n---\na");
      await step(undo);
      expect(await saved()).toBe("---\ncustom: old # keep me\nreviewer: alice\n---\n");
    });
  });

});
