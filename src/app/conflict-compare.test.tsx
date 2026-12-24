// @vitest-environment jsdom
/**
 * 競合の差分（ADR-038、v0.3.0 PR5）の入口から決めるまでを、App を通して確かめる。
 * 比べる画面の差分は jsdom では Worker が無いので、1 フレーム後に UI thread で計算する経路になる。
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isolateHistory, redo, undo } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import { App } from "./App";
import { appCommands, type AppCommandActions } from "./AppCommandPalette";
import { COMPARE_TIMEOUT, DocumentService, documentService } from "@/services/document-service";
import * as native from "@/services/native-bridge";
import {
  externalDelete,
  externalWrite,
  fallbackKeptExternals,
  recoveryState,
  resetFallback,
} from "@/services/native-bridge/browser-fallback";
import { settingsService } from "@/services/settings-service";
import { workspaceService } from "@/services/workspace-service";

// jsdom の Range には getClientRects が無く、CodeMirror の計測 rAF が未処理例外になる。
if (!("getClientRects" in Range.prototype)) {
  Object.defineProperty(Range.prototype, "getClientRects", {
    value: () => ({ length: 0, item: () => null, [Symbol.iterator]: [][Symbol.iterator] }),
  });
}
if (!("showModal" in HTMLDialogElement.prototype)) {
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", { value() { this.open = true; } });
  Object.defineProperty(HTMLDialogElement.prototype, "close", { value() { this.open = false; } });
}

const PATH = "/notes/a.md";
const MINE = "# A\n前\n自分の一\n1\n2\n3\n4\n5\n6\n7\n8\n自分の二\n後";
const THEIRS = "# A\n前\n外部の一\n1\n2\n3\n4\n5\n6\n7\n8\n外部の二\n後";

let host: HTMLDivElement;
let root: Root;
let prepareClose: (() => Promise<boolean>) | null;

const tick = (ms = 10) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

async function until(check: () => boolean, label: string) {
  for (let i = 0; i < 100; i += 1) {
    if (check()) return;
    await tick();
  }
  throw new Error(`待ちきれなかった: ${label}`);
}

const buttons = (scope: ParentNode) => [...scope.querySelectorAll<HTMLButtonElement>("button")];
const button = (scope: ParentNode, label: string) => {
  const found = buttons(scope).find((b) => b.textContent === label);
  if (!found) throw new Error(`ボタンが無い: ${label}`);
  return found;
};
const conflictBanner = () =>
  [...host.querySelectorAll<HTMLElement>('.banner[role="alert"]')].find((b) =>
    buttons(b).some((x) => x.textContent === "コピーを保存…"),
  ) ?? null;
const compare = () => host.querySelector<HTMLElement>(".compare");
const editorOf = () => EditorView.findFromDOM(host.querySelector<HTMLElement>(".cm-editor")!)!;
const hunkStates = () => [...host.querySelectorAll(".compare-hunk-state")].map((e) => e.textContent);

async function click(el: HTMLElement) {
  await act(async () => {
    el.click();
  });
  await tick();
}

/** dirty の文書に外部変更 B が来て競合し、banner の「差分を見る」で比べる画面を開く。 */
async function openConflictCompare() {
  await documentService.open(PATH);
  await act(async () => {
    root.render(<App />);
  });
  await tick();
  await act(async () => {
    const view = editorOf();
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: MINE }, annotations: isolateHistory.of("full") });
    externalWrite(PATH, THEIRS);
    await documentService.handleExternalChange(PATH, await native.documentRevision(PATH));
  });
  await until(() => conflictBanner() != null, "競合の banner");
  await click(button(conflictBanner()!, "差分を見る"));
  await until(() => hunkStates().length === 2, "かたまりの表示");
}

describe("競合の差分（ADR-038）", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    resetFallback();
    settingsService.update({ openLastNoteOnLaunch: false, lastWorkspace: null, viewMode: "write" });
    vi.spyOn(settingsService, "load").mockResolvedValue();
    vi.spyOn(native, "takeLaunchTarget").mockResolvedValue(null);
    vi.spyOn(native, "registerDocumentWindow").mockResolvedValue();
    vi.spyOn(native, "onOpenTarget").mockResolvedValue(() => {});
    vi.spyOn(native, "onDropRejected").mockResolvedValue(() => {});
    prepareClose = null;
    vi.spyOn(native, "onWindowClose").mockImplementation(async (prepare) => {
      prepareClose = prepare;
      return () => {};
    });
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
    // 競合のままだと close が文書を閉じられない。外部の版を採って片付ける。
    if (documentService.session?.saveState === "conflict") await documentService.reloadFromDisk();
    await documentService.close();
  });

  it("AC-T-1: 競合の banner の先頭に「差分を見る」があり、Command Palette には競合の間だけ出る", async () => {
    await openConflictCompare();
    expect(buttons(conflictBanner()!).map((b) => b.textContent)).toEqual([
      "差分を見る",
      "自分の変更を残す",
      "ディスクから再読込",
      "コピーを保存…",
    ]);
    const base = {} as AppCommandActions;
    expect(appCommands({ ...base, openConflictDiff: () => {} }).map((c) => c.label)).toContain("差分を見る");
    expect(appCommands(base).map((c) => c.label)).not.toContain("差分を見る");
  });

  it("AC-T-1: missing の banner には「差分を見る」が無い", async () => {
    await documentService.open(PATH);
    await act(async () => {
      root.render(<App />);
    });
    await act(async () => {
      documentService.edit("自分");
      documentService.handleExternalDelete(PATH);
    });
    const banner = host.querySelector<HTMLElement>('.banner[role="alert"]')!;
    expect(buttons(banner).map((b) => b.textContent)).not.toContain("差分を見る");
    await act(async () => {
      externalWrite(PATH, "戻した");
      await documentService.close(documentService.session!);
    });
  });

  it("AC-T-4 AC-T-5 AC-R-6: かたまりをキーボードとボタンで選び、決めると原本と Editor が結果になり、支援技術にだけ伝える", async () => {
    await openConflictCompare();
    // 開いた直後はすべて「自分」。開いた時点で recovery snapshot を書いている（AC-T-11）。
    expect(hunkStates()).toEqual(["自分の版を使う", "自分の版を使う"]);
    expect(recoveryState().live.map((s) => s.content)).toEqual([MINE]);

    // Alt+↓ で最初のかたまりへ、Enter で切り替える。
    const section = compare()!;
    await act(async () => {
      section.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", altKey: true, bubbles: true }));
    });
    await act(async () => {
      section.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(hunkStates()).toEqual(["外部の版を使う", "自分の版を使う"]);
    // ボタンでも切り替えられる（往復）。
    await click(button(host.querySelector('.compare-hunk[data-hunk="1"]')!, "外部の版にする"));
    expect(hunkStates()).toEqual(["外部の版を使う", "外部の版を使う"]);
    await click(button(host.querySelector('.compare-hunk[data-hunk="1"]')!, "自分の版に戻す"));
    expect(hunkStates()).toEqual(["外部の版を使う", "自分の版を使う"]);
    // 決めるまで原本は変わらない。
    expect((await native.readDocument(PATH)).content).toBe(THEIRS);

    await click(button(compare()!, "この内容で決める"));
    await until(() => compare() == null, "比べる画面が閉じる");

    const result = "# A\n前\n外部の一\n1\n2\n3\n4\n5\n6\n7\n8\n自分の二\n後";
    expect((await native.readDocument(PATH)).content).toBe(result);
    expect(fallbackKeptExternals()).toEqual([{ path: PATH, content: THEIRS }]);
    expect(recoveryState().discarded.map((s) => s.content)).toEqual([MINE]);
    expect(documentService.session?.saveState).toBe("clean");
    expect(host.querySelector(".cm-content")?.textContent).toContain("外部の一");
    expect(host.querySelector(".cm-content")?.textContent).toContain("自分の二");
    expect(conflictBanner()).toBeNull();
    expect(host.querySelector('.sr-only[role="status"]')?.textContent).toBe("競合を解決しました");
    expect(host.querySelector(".toast")).toBeNull();
  });

  it("AC-T-4: Alt+↓ でフォーカスしたボタンで Enter（ネイティブの click）しても、フォーカスが比べる画面に残り、続けて移れる", async () => {
    await openConflictCompare();
    const key = async (target: Element, init: KeyboardEventInit) => {
      await act(async () => {
        target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, ...init }));
      });
    };
    await key(compare()!, { key: "ArrowDown", altKey: true });
    const first = document.activeElement as HTMLButtonElement;
    expect(first.closest(".compare-hunk")?.getAttribute("data-hunk")).toBe("0");
    // 実際の Enter はフォーカスされたボタンに届き、ブラウザが click にする。
    await key(first, { key: "Enter" });
    await act(async () => {
      first.click();
    });
    expect(hunkStates()).toEqual(["外部の版を使う", "自分の版を使う"]);
    const after = document.activeElement as HTMLElement;
    expect(after.closest(".compare-hunk")?.getAttribute("data-hunk")).toBe("0");
    expect(after.textContent).toBe("自分の版に戻す");
    // 続けて Alt+↓ で次のかたまりへ、Esc で閉じられる。
    await key(after, { key: "ArrowDown", altKey: true });
    expect((document.activeElement as HTMLElement).closest(".compare-hunk")?.getAttribute("data-hunk")).toBe("1");
    await key(document.activeElement!, { key: "Escape" });
    expect(compare()).toBeNull();
  });

  it("書けたあとに確かめられず競合に戻っても、Editor・本文・控えを書いた結果にそろえ、追記も結果に足す", async () => {
    await openConflictCompare();
    const result = "# A\n前\n外部の一\n1\n2\n3\n4\n5\n6\n7\n8\n自分の二\n後";
    const real = native.saveDocument;
    vi.spyOn(native, "saveDocument").mockImplementationOnce(async (input) => {
      const written = await real(input);
      // 書いたあと応答の前に外部の版が書き戻され、そのあとの再照合も読み直しもできない。
      await new Promise((resolve) => setTimeout(resolve, 5));
      externalWrite(PATH, THEIRS);
      await documentService.handleExternalChange(PATH, await native.documentRevision(PATH));
      vi.spyOn(native, "documentRevision").mockRejectedValueOnce(new native.NativeError("IO_ERROR"));
      vi.spyOn(native, "readDocument").mockRejectedValueOnce(new native.NativeError("IO_ERROR"));
      return written;
    });
    await click(button(host.querySelector('.compare-hunk[data-hunk="0"]')!, "外部の版にする"));
    await click(button(compare()!, "この内容で決める"));
    await until(() => compare() == null, "比べる画面が閉じる");

    expect(documentService.session?.saveState).toBe("conflict");
    expect(documentService.session?.text).toBe(result);
    expect(recoveryState().live.map((r) => r.content)).toEqual([result]);
    expect(conflictBanner()?.textContent).toContain("保存したあと、ファイルの今の内容を確かめられませんでした。");
    expect(host.querySelector('.sr-only[role="status"]')?.textContent).not.toBe("競合を解決しました");
    const view = EditorView.findFromDOM(host.querySelector<HTMLElement>(".cm-editor")!)!;
    expect(view.state.doc.toString()).toBe(result);
    // 1 文字足すと、決める前の本文ではなく結果に足される。
    await act(async () => {
      view.dispatch({ changes: { from: view.state.doc.length, insert: "!" } });
    });
    await tick(50);
    expect(documentService.session?.text).toBe(`${result}!`);
  });

  it("書けた直後に原本が消えても、原本を作り直さず、Editor・本文・控えに書いた結果を残し、追記も結果に足す", async () => {
    await openConflictCompare();
    const result = "# A\n前\n外部の一\n1\n2\n3\n4\n5\n6\n7\n8\n自分の二\n後";
    const real = native.saveDocument;
    vi.spyOn(native, "saveDocument").mockImplementationOnce(async (input) => {
      const written = await real(input);
      externalDelete(PATH);
      documentService.handleExternalDelete(PATH);
      // 削除の通知で比べる画面が先に閉じる。そのあとで応答が返る。
      await new Promise((resolve) => setTimeout(resolve, 20));
      return written;
    });
    await click(button(host.querySelector('.compare-hunk[data-hunk="0"]')!, "外部の版にする"));
    await click(button(compare()!, "この内容で決める"));
    await until(() => documentService.session?.text === result, "書いた結果が本文になる");
    await tick(50);

    expect(compare()).toBeNull();
    expect(documentService.session?.saveState).toBe("missing");
    await expect(native.readDocument(PATH)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(recoveryState().live.map((r) => r.content)).toEqual([result]);
    expect(host.querySelector('.sr-only[role="status"]')?.textContent).not.toBe("競合を解決しました");
    const view = EditorView.findFromDOM(host.querySelector<HTMLElement>(".cm-editor")!)!;
    expect(view.state.doc.toString()).toBe(result);
    await act(async () => {
      view.dispatch({ changes: { from: view.state.doc.length, insert: "!" } });
    });
    await tick(50);
    expect(documentService.session?.text).toBe(`${result}!`);
  });

  it("選び直しのための比べ直しに失敗しても、例外を外へ出さず、古い比較を閉じて競合の banner に戻る", async () => {
    await openConflictCompare();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      externalWrite(PATH, "# A\nC の本文");
      await documentService.handleExternalChange(PATH, await native.documentRevision(PATH));
    });
    // 決めると changed になり、App が比べ直しに行く。その読み込みを失敗させる。
    let reads = 0;
    vi.spyOn(native, "readDocument").mockImplementation(async () => {
      reads += 1;
      throw new native.NativeError("IO_ERROR");
    });
    await click(button(compare()!, "すべて自分の版"));
    await until(() => compare() == null, "古い比較が閉じる");
    expect(reads).toBeGreaterThan(0);
    expect(conflictBanner()).not.toBeNull();
    expect(documentService.session?.saveState).toBe("conflict");
    expect((await native.documentRevision(PATH)).contentHash).toBeTruthy();
    vi.mocked(native.readDocument).mockRestore();
  });

  it("P0: 部分的な取り込みのあと控えの削除待ちに外部の版で読み直したら、古い結果を Editor に流さず、autosave でも外部の版を上書きしない", async () => {
    await openConflictCompare();
    const external = "# A\n前\n外部の一\n1\n2\n3\n4\n5\n6\n7\n8\n外部の二\n後\n外で再び";
    let release!: () => void;
    const reloaded = new Promise<void>((resolve) => {
      release = resolve;
    });
    const realClear = native.clearRecoverySnapshot;
    vi.spyOn(native, "clearRecoverySnapshot").mockImplementationOnce(async (path) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      externalWrite(PATH, external);
      await documentService.handleExternalChange(PATH, await native.documentRevision(PATH));
      // 読み直した Editor を描画してから、削除待ちを解放する。
      await reloaded;
      return realClear(path);
    });
    await click(button(host.querySelector('.compare-hunk[data-hunk="0"]')!, "外部の版にする"));
    await click(button(compare()!, "この内容で決める"));
    await until(() => documentService.session?.text === external, "外部の版の読み直し");
    await tick(50);
    release();
    await until(() => compare() == null, "比べる画面が閉じる");

    expect(host.querySelector(".cm-content")?.textContent).toContain("外で再び");
    expect(documentService.session?.saveState).toBe("clean");
    await tick(1500);
    expect((await native.readDocument(PATH)).content).toBe(external);
    expect(documentService.session?.saveState).toBe("clean");
  });

  /** 部分決定（先頭だけ外部）の結果 M。 */
  const PARTIAL = MINE.replace("自分の一", "外部の一");
  const typeAtEnd = (text: string) =>
    act(async () => {
      const view = editorOf();
      view.dispatch({ changes: { from: view.state.doc.length, insert: text }, userEvent: "input.type" });
    });
  const hold = () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    return { held, release };
  };
  const decidePartial = async () => {
    await click(button(host.querySelector('.compare-hunk[data-hunk="0"]')!, "外部の版にする"));
    await click(button(compare()!, "この内容で決める"));
  };

  it("P1: 部分決定のあと控えの削除待ちに追記しても、決めた結果に足され、自動保存で決める前の本文に戻らない", async () => {
    await openConflictCompare();
    const { held, release } = hold();
    const realClear = native.clearRecoverySnapshot;
    vi.spyOn(native, "clearRecoverySnapshot").mockImplementationOnce(async (path) => {
      await held;
      return realClear(path);
    });
    await decidePartial();
    // 控えの削除が返らなくても、比べる画面は閉じ、Editor は結果になっていて入力できる。
    await until(() => compare() == null, "比べる画面が閉じる");
    expect(editorOf().state.doc.toString()).toBe(PARTIAL);
    await typeAtEnd("!");
    release();
    await until(() => documentService.session?.saveState === "clean", "自動保存");
    expect((await native.readDocument(PATH)).content).toBe(`${PARTIAL}!`);
    expect(editorOf().state.doc.toString()).toBe(`${PARTIAL}!`);
  });

  it("P1: 書込の応答が返らないあいだも比べる画面は閉じられる。結果が Editor に入るまで入力を受け付けない", async () => {
    await openConflictCompare();
    const { held, release } = hold();
    const realSave = native.saveDocument;
    vi.spyOn(native, "saveDocument").mockImplementationOnce(async (input) => {
      const written = await realSave(input);
      await held;
      return written;
    });
    await decidePartial();
    await click(button(compare()!, "閉じる（Esc）"));
    expect(compare()).toBeNull();
    await typeAtEnd("!");
    expect(editorOf().state.readOnly).toBe(true);
    expect(editorOf().state.doc.toString()).toBe(MINE);
    release();
    await until(() => documentService.session?.saveState === "clean", "決着");
    expect(editorOf().state.doc.toString()).toBe(PARTIAL);
    await tick();
    expect(editorOf().state.readOnly).toBe(false);
    await typeAtEnd("!");
    await until(() => documentService.session?.saveState === "clean", "自動保存");
    expect((await native.readDocument(PATH)).content).toBe(`${PARTIAL}!`);
  });

  const mineShown = () => documentService.session!.text;
  const live = () => recoveryState().live.map((r) => r.content);

  it("AC-T-10: 変換中に「差分を見る」を押したら、変換を奪わず、確定した本文で開いて控えにも書く", async () => {
    await openConflictCompare();
    await click(button(compare()!, "閉じる（Esc）"));
    const view = editorOf();
    const compose = (type: "compositionstart" | "compositionend") =>
      view.contentDOM.dispatchEvent(new CompositionEvent(type, { bubbles: true }));
    const composeAtEnd = (insert: string) =>
      view.dispatch({ changes: { from: view.state.doc.length, insert }, userEvent: "input.type.compose" });
    await act(async () => {
      compose("compositionstart");
      composeAtEnd("追");
    });
    expect(view.compositionStarted).toBe(true);
    await click(button(conflictBanner()!, "差分を見る"));
    await tick(30);
    // 確定を待つあいだは読み取り専用にせず、変換を続けられる。
    expect(compare()).toBeNull();
    expect(view.state.readOnly).toBe(false);
    await act(async () => {
      composeAtEnd("記");
      compose("compositionend");
    });
    await until(() => hunkStates().length > 0, "比べる画面");
    expect(mineShown()).toBe(`${MINE}追記`);
    expect(compare()!.textContent).toContain("追記");
    expect(live()).toEqual([mineShown()]);
  });

  /** 外部の版の読み込みを止めたまま「差分を見る」を押す。 */
  const openHeld = async () => {
    await openConflictCompare();
    await click(button(compare()!, "閉じる（Esc）"));
    const { held, release } = hold();
    const realRead = native.readDocument;
    vi.spyOn(native, "readDocument").mockImplementationOnce(async (path) => {
      const doc = await realRead(path);
      await held;
      return doc;
    });
    await click(button(conflictBanner()!, "差分を見る"));
    return release;
  };

  it.each(["Undo", "IME の再入力"])(
    "AC-T-11: 読み込み中の「末尾の削除 → 定期書込 → %s → 応答 → 即再起動」で、比べる画面に出した本文を失わない",
    async (how) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
      try {
        const release = await openHeld();
        await until(() => vi.mocked(native.readDocument).mock.calls.length > 0, "外部の版の読み込み");
        const view = editorOf();
        const tail = "自分の二\n後".length;
        await act(async () => {
          const end = view.state.doc.length;
          view.dispatch({ changes: { from: end - tail, to: end }, userEvent: "delete.backward" });
        });
        await act(() => vi.advanceTimersByTimeAsync(5_000));
        await act(async () => {
          if (how === "Undo") undo(view);
          else {
            view.contentDOM.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
            view.dispatch({
              changes: { from: MINE.length - tail, to: view.state.doc.length, insert: MINE.slice(-tail) },
              userEvent: "input.type.compose",
            });
            view.contentDOM.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
          }
        });
        release();
        await until(() => hunkStates().length === 2, "比べる画面");
        expect(mineShown()).toBe(MINE);
        expect(view.state.doc.toString()).toBe(MINE);
        // 見せた瞬間に停止した想定。時計を進めずに開き直す。
        expect(live()).toEqual([MINE]);
        const restarted = new DocumentService();
        await restarted.open(PATH);
        expect(restarted.session).toMatchObject({ text: MINE, saveState: "recovered" });
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("AC-T-11: 開き始めてから閉じるまで Editor は読み取り専用で、閉じると入力できる", async () => {
    const release = await openHeld();
    await until(() => editorOf().state.readOnly, "読み取り専用");
    await typeAtEnd("!");
    expect(undo(editorOf())).toBe(false);
    expect(mineShown()).toBe(MINE);
    release();
    await until(() => hunkStates().length === 2, "比べる画面");
    expect(editorOf().state.readOnly).toBe(true);
    await click(button(compare()!, "閉じる（Esc）"));
    expect(editorOf().state.readOnly).toBe(false);
    await typeAtEnd("!");
    expect(mineShown()).toBe(`${MINE}!`);
  });

  it("AC-T-11: 外部の版の読み込みが返らなくても、閉じる操作は終了確認を出せて、別の文書へ移れば入力できる", async () => {
    const release = await openHeld();
    await until(() => editorOf().state.readOnly, "読み取り専用");
    let closing!: Promise<boolean>;
    await act(async () => {
      closing = prepareClose!();
    });
    await until(() => host.querySelector("dialog[open]") != null, "終了確認");
    await click(button(host.querySelector("dialog[open]")!, "キャンセル"));
    expect(await closing).toBe(false);
    // 破棄して閉じ、別の文書を開く（応答はまだ返らない）。
    await act(async () => {
      expect(await documentService.close(documentService.session!)).toBe(true);
      externalWrite("/notes/other.md", "別の文書");
      await documentService.open("/notes/other.md");
    });
    await tick();
    expect(editorOf().state.readOnly).toBe(false);
    await typeAtEnd("!");
    expect(mineShown()).toBe("別の文書!");
    release();
    await tick(30);
    expect(compare()).toBeNull();
    expect(editorOf().state.readOnly).toBe(false);
    await act(async () => {
      await documentService.save();
    });
  });

  it("AC-T-11: 外部の版の読み込みが返らなければあきらめて理由を出し、入力できる状態に戻す。遅れた応答では開かない", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    try {
      const release = await openHeld();
      await until(() => editorOf().state.readOnly, "読み取り専用");
      await act(() => vi.advanceTimersByTimeAsync(COMPARE_TIMEOUT));
      await until(() => host.textContent?.includes("差分を開けませんでした") ?? false, "開けなかった理由");
      expect(editorOf().state.readOnly).toBe(false);
      expect(conflictBanner()).not.toBeNull();
      await typeAtEnd("!");
      expect(mineShown()).toBe(`${MINE}!`);
      release();
      await tick(30);
      expect(compare()).toBeNull();
      expect(editorOf().state.readOnly).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("AC-T-11: 比べる画面が出るまでに原稿が進んだら、今の原稿で開き直し、控えもそろえる", async () => {
    await openConflictCompare();
    await act(async () => documentService.edit(`${mineShown()}追記`));
    await until(() => compare()?.textContent?.includes("追記") ?? false, "今の原稿での比較");
    expect(live()).toEqual([mineShown()]);
  });

  it("AC-T-9: 閉じると何も決めずに Editor に戻り、banner は残り、autosave は止まったまま", async () => {
    await openConflictCompare();
    await click(button(compare()!, "閉じる（Esc）"));
    expect(compare()).toBeNull();
    expect(conflictBanner()).not.toBeNull();
    await tick(1500);
    expect(documentService.session?.saveState).toBe("conflict");
    expect((await native.readDocument(PATH)).content).toBe(THEIRS);
  });

  it("AC-T-8: 比べている間に C が届いたら、決めても C を上書きせず、C で作り直して選び直させる", async () => {
    await openConflictCompare();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      externalWrite(PATH, "# A\nC の本文");
      await documentService.handleExternalChange(PATH, await native.documentRevision(PATH));
    });
    await click(button(compare()!, "すべて自分の版"));
    await until(() => host.querySelector(".compare-notice") != null, "選び直しの一文");

    expect((await native.readDocument(PATH)).content).toBe("# A\nC の本文");
    expect(host.querySelector(".compare-notice")?.textContent).toBe(
      "ファイルが外で再び変更されました。もう一度選んでください。",
    );
    await until(() => host.querySelector(".compare-line--theirs")?.textContent === "C の本文", "C との差分");
    expect(documentService.session?.saveState).toBe("conflict");
    expect(fallbackKeptExternals()).toEqual([]);
  });

  it("AC-T-12: 比べる画面を開いたままの終了では、競合と同じ終了確認を出し、確認なしに閉じない", async () => {
    await openConflictCompare();
    expect(prepareClose).not.toBeNull();
    let settled: boolean | null = null;
    void prepareClose!().then((leave) => {
      settled = leave;
    });
    await until(() => host.querySelector(".close-dialog") != null, "終了確認");
    expect(settled).toBeNull();
    await click(button(host.querySelector(".close-dialog")!, "キャンセル"));
    await until(() => settled !== null, "終了の取り消し");
    expect(settled).toBe(false);
    expect(compare()).not.toBeNull();
    expect(documentService.session?.text).toBe(MINE);
    // 文書の切り替えも、競合のままでは行わない。
    expect(await documentService.open("/notes/b.md")).toBe(false);
    expect(documentService.session?.path).toBe(PATH);
  });
  it("AC-T-5 AC-S-9: Front Matter のかたまりを外部の版にして決めたあと Raw で足しても、本文での Undo / Redo は 1 つずつ効く", async () => {
    const body = (who: string) => `# A\n前\n${who}の一\n1\n2\n3\n4\n5\n6\n7\n8\n${who}の二\n後`;
    const KEEP = "---\ncustom: keep\n---\n";
    const THEIRS_FM = "---\ncustom: theirs\n---\n";
    externalWrite(PATH, KEEP + body("元"));
    await documentService.open(PATH);
    await act(async () => {
      root.render(<App />);
    });
    await tick();
    await act(async () => {
      const view = editorOf();
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: body("自分") }, annotations: isolateHistory.of("full") });
      externalWrite(PATH, THEIRS_FM + body("外部"));
      await documentService.handleExternalChange(PATH, await native.documentRevision(PATH));
    });
    await until(() => conflictBanner() != null, "競合の banner");
    await click(button(conflictBanner()!, "差分を見る"));
    await until(() => hunkStates().length === 3, "かたまりの表示");
    await click(button(host.querySelector('.compare-hunk[data-hunk="0"]')!, "外部の版にする"));
    await click(button(compare()!, "この内容で決める"));
    await until(() => compare() == null, "比べる画面が閉じる");
    const decided = THEIRS_FM + body("自分");
    expect((await native.readDocument(PATH)).content).toBe(decided);

    const summary = () => host.querySelector<HTMLElement>('[aria-label="メタデータ"]');
    await until(() => summary() != null, "メタデータ");
    await click(summary()!);
    await click([...host.querySelectorAll<HTMLElement>('[role="tab"]')].find((x) => x.textContent === "Raw")!);
    const raw = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="YAML front matter"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(raw, `${raw.value}\nreviewer: alice # keep me`);
      raw.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await tick();
    const saved = async () => {
      await act(() => documentService.flush());
      return (await native.readDocument(PATH)).content;
    };
    const added = "---\ncustom: theirs\nreviewer: alice # keep me\n---\n" + body("自分");
    expect(await saved()).toBe(added);

    await act(async () => {
      undo(editorOf());
    });
    expect(await saved()).toBe(decided);
    await act(async () => {
      undo(editorOf());
    });
    expect(await saved()).toBe(KEEP + body("自分"));
    await act(async () => {
      redo(editorOf());
      redo(editorOf());
    });
    expect(await saved()).toBe(added);
  });
});
