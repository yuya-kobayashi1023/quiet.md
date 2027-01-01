// @vitest-environment jsdom
/**
 * IME 変換が自動保存（700ms）をまたぐ場合の確定・取消と、変換中の F8 / F9 / Enter の扱い（#80）。
 *
 * - G-023: 仮想時計で 700ms の自動保存デバウンスをまたぐ変換中・確定後・取消後の保存呼び出し全件を固定する。
 * - G-019: 変換中（isComposing / keyCode 229 / CodeMirror の compositionStarted）に
 *   F8 / F9 / Enter がショートカット発火・モード切替・preventDefault を起こさないことを App 結合で固定する。
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { Editor } from "@/features/editor/Editor";
import { AUTOSAVE_DELAY, DocumentService, documentService } from "@/services/document-service";
import * as native from "@/services/native-bridge";
import {
  externalWrite,
  resetFallback,
  setFallbackDelay,
} from "@/services/native-bridge/browser-fallback";
import { settingsService } from "@/services/settings-service";
import { workspaceService } from "@/services/workspace-service";
import { App } from "./App";

// jsdom の Range には getClientRects が無く、CodeMirror の計測 rAF が未処理例外になる。
if (!("getClientRects" in Range.prototype)) {
  Object.defineProperty(Range.prototype, "getClientRects", {
    value: () => ({ length: 0, item: () => null, [Symbol.iterator]: [][Symbol.iterator] }),
  });
}

if (!("scrollIntoView" in Element.prototype)) {
  Object.defineProperty(Element.prototype, "scrollIntoView", { value() {} });
}

const NOTE_PATH = "/notes/a.md";
const INITIAL = "# IME メモ\n\n本文:";
const UNCOMMITTED_STEPS = ["か", "かん", "かんじ"] as const;

describe("G-023: IME 変換が自動保存（700ms）をまたぐ場合の確定・取消（#80）", () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    setFallbackDelay(0);
    resetFallback();
    externalWrite(NOTE_PATH, INITIAL);
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root!.unmount();
      });
      root = null;
    }
    host.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setFallbackDelay(0);
  });

  /** Editor + DocumentService を開き、確定追記 A の直後に「かんじ」の変換を開始して 700ms をまたぐ。 */
  async function startCompositionAcrossAutosave() {
    const service = new DocumentService();
    await service.open(NOTE_PATH);
    const saveSpy = vi.spyOn(native, "saveDocument");
    let view: EditorView | null = null;

    const state = service.store.get();
    act(() => {
      root!.render(
        <Editor
          documentKey={`${state.loadId}:${state.session!.path}`}
          initialText={state.session!.text}
          fontSize={15}
          tabWidth={2}
          lineWrap
          spellCheck={false}
          halfWidthAscii
          halfWidthSeparators={false}
          onChange={(text) => service.edit(text)}
          onPendingChange={(readBody) =>
            service.markPendingEdit(state.session!.path, state.loadId, readBody)
          }
          onCursorChange={vi.fn()}
          onReady={(v) => {
            view = v;
          }}
        />,
      );
    });
    expect(view).not.toBeNull();
    const editorView = view!;

    // 1. 確定した追記 A（通常入力）。
    const baseEnd = editorView.state.doc.length;
    act(() => {
      editorView.dispatch({
        changes: { from: baseEnd, to: baseEnd, insert: "A" },
        selection: { anchor: baseEnd + 1 },
        userEvent: "input.type",
      });
    });
    expect(service.session?.text).toBe(`${INITIAL}A`);
    expect(service.session?.saveState).toBe("dirty");

    // 2. 700ms の自動保存前に IME 変換（か → かん → かんじ）を開始して保持する。
    const composeStart = editorView.state.doc.length;
    act(() => {
      editorView.contentDOM.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    });
    let prevLen = 0;
    for (const chunk of UNCOMMITTED_STEPS) {
      act(() => {
        editorView.dispatch({
          changes: { from: composeStart, to: composeStart + prevLen, insert: chunk },
          selection: { anchor: composeStart + chunk.length },
          userEvent: "input.type.compose",
        });
      });
      prevLen = chunk.length;
    }
    expect(editorView.state.doc.toString()).toBe(`${INITIAL}Aかんじ`);

    // 3. 700ms 直前では未保存、700ms 超過後は先行追記 A だけが 1 回保存される。
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DELAY - 1);
    expect(saveSpy).toHaveBeenCalledTimes(0);

    await vi.advanceTimersByTimeAsync(1 + 500);
    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect(saveSpy.mock.calls[0]![0].content).toBe(`${INITIAL}A`);
    expect((await native.readDocument(NOTE_PATH)).content).toBe(`${INITIAL}A`);
    expect(service.session?.saveState).toBe("dirty");
    expect(editorView.state.doc.toString()).toBe(`${INITIAL}Aかんじ`);

    return { service, saveSpy, editorView, composeStart, composingLen: prevLen };
  }

  function assertNoUncommittedInSaves(saveSpy: ReturnType<typeof vi.spyOn>) {
    expect(saveSpy.mock.calls.length).toBeGreaterThan(0);
    for (const [req] of saveSpy.mock.calls) {
      for (const fragment of UNCOMMITTED_STEPS) {
        expect(req.content).not.toContain(fragment);
      }
    }
  }

  it("AC-C-2 AC-J-3: 追記 A の直後の IME 変換が 700ms 自動保存をまたいでも A だけ保存し、確定「漢字」は 1 回だけ保存される", async () => {
    const { service, saveSpy, editorView, composeStart, composingLen } =
      await startCompositionAcrossAutosave();

    // 「漢字」で確定する。
    act(() => {
      editorView.dispatch({
        changes: { from: composeStart, to: composeStart + composingLen, insert: "漢字" },
        selection: { anchor: composeStart + 2 },
        userEvent: "input.type.compose",
      });
      editorView.contentDOM.dispatchEvent(
        new CompositionEvent("compositionend", { data: "漢字", bubbles: true }),
      );
    });

    // 0ms の確定同期で session.text が更新されるが、700ms 前にはまだ保存しない。
    await vi.advanceTimersByTimeAsync(10);
    expect(service.session?.text).toBe(`${INITIAL}A漢字`);
    expect(saveSpy).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(AUTOSAVE_DELAY - 20);
    expect(saveSpy).toHaveBeenCalledTimes(1);

    // 700ms 到達で「漢字」を含む本文がちょうど 1 回だけ保存される。さらに時間を進めても二重保存しない。
    await vi.advanceTimersByTimeAsync(20 + AUTOSAVE_DELAY * 2);
    expect(saveSpy).toHaveBeenCalledTimes(2);
    expect(saveSpy.mock.calls.map(([req]) => req.content)).toEqual([
      `${INITIAL}A`,
      `${INITIAL}A漢字`,
    ]);
    assertNoUncommittedInSaves(saveSpy);
    expect(service.session?.saveState).toBe("clean");
    expect(editorView.state.doc.toString()).toBe(`${INITIAL}A漢字`);
    expect((await native.readDocument(NOTE_PATH)).content).toBe(`${INITIAL}A漢字`);
  });

  it("AC-C-2 AC-J-3: 追記 A の直後の IME 変換が 700ms 自動保存をまたいだ後に取り消すと、A のまま clean に戻り余分な保存をしない", async () => {
    const { service, saveSpy, editorView, composeStart, composingLen } =
      await startCompositionAcrossAutosave();

    // 変換を取り消して未確定文字を消す。
    act(() => {
      editorView.dispatch({
        changes: { from: composeStart, to: composeStart + composingLen, insert: "" },
        selection: { anchor: composeStart },
        userEvent: "input.type.compose",
      });
      editorView.contentDOM.dispatchEvent(
        new CompositionEvent("compositionend", { data: "", bubbles: true }),
      );
    });

    // 0ms 同期で clean に戻り、さらに自動保存期間を複数回またいでも追加保存しない。
    await vi.advanceTimersByTimeAsync(10);
    expect(service.session?.text).toBe(`${INITIAL}A`);
    expect(service.session?.saveState).toBe("clean");

    await vi.advanceTimersByTimeAsync(AUTOSAVE_DELAY * 3);
    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect(saveSpy.mock.calls.map(([req]) => req.content)).toEqual([`${INITIAL}A`]);
    assertNoUncommittedInSaves(saveSpy);
    expect(editorView.state.doc.toString()).toBe(`${INITIAL}A`);
    expect((await native.readDocument(NOTE_PATH)).content).toBe(`${INITIAL}A`);

    // 取消後の通常追記も、取り消した文字を復活させずに保存できる。
    const nextPos = editorView.state.doc.length;
    act(() => {
      editorView.dispatch({
        changes: { from: nextPos, to: nextPos, insert: "B" },
        selection: { anchor: nextPos + 1 },
        userEvent: "input.type",
      });
    });
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DELAY + 100);
    expect(saveSpy).toHaveBeenCalledTimes(2);
    expect(saveSpy.mock.calls.map(([req]) => req.content)).toEqual([
      `${INITIAL}A`,
      `${INITIAL}AB`,
    ]);
    assertNoUncommittedInSaves(saveSpy);
    expect(service.session?.saveState).toBe("clean");
    expect((await native.readDocument(NOTE_PATH)).content).toBe(`${INITIAL}AB`);
  });
});

describe("G-019: IME 変換中の F8 / F9 / Enter が App のショートカットや preventDefault を発火させない（#80）", () => {
  let host: HTMLDivElement;
  let root: Root;

  const tick = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 10)));
  const editorOf = () => EditorView.findFromDOM(host.querySelector<HTMLElement>(".pane .cm-editor")!)!;

  function dispatchKey(target: EventTarget, key: string, extra: { isComposing?: boolean; keyCode?: number } = {}) {
    const event = new KeyboardEvent("keydown", {
      key,
      bubbles: true,
      cancelable: true,
      isComposing: extra.isComposing ?? false,
    });
    if (extra.keyCode !== undefined) {
      Object.defineProperty(event, "keyCode", { value: extra.keyCode });
    }
    act(() => {
      target.dispatchEvent(event);
    });
    return event;
  }

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    resetFallback();
    settingsService.update({
      openLastNoteOnLaunch: false,
      lastWorkspace: null,
      viewMode: "write",
      autosave: false,
      focusMode: false,
      typewriterMode: false,
      zenMode: false,
    });
    vi.spyOn(settingsService, "load").mockResolvedValue();
    vi.spyOn(native, "takeLaunchTarget").mockResolvedValue(null);
    vi.spyOn(native, "registerDocumentWindow").mockResolvedValue();
    vi.spyOn(native, "onOpenTarget").mockResolvedValue(() => {});
    vi.spyOn(native, "onDropRejected").mockResolvedValue(() => {});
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
    externalWrite(NOTE_PATH, "片付け");
    if (documentService.session?.saveState !== "clean") await documentService.reloadFromDisk();
    await documentService.close();
    settingsService.update({ autosave: true, focusMode: false, typewriterMode: false, zenMode: false });
  });

  it("AC-Q-9: isComposing / keyCode 229 / CodeMirror compositionStarted の各条件で F8・F9・Enter がモード切替も preventDefault も起こさない", async () => {
    const initial = "- 項目A";
    externalWrite(NOTE_PATH, initial);
    await documentService.open(NOTE_PATH);
    await act(async () => {
      root.render(<App />);
    });
    await tick();

    const view = editorOf();
    act(() => {
      view.dispatch({ selection: { anchor: initial.length } });
    });

    // 1. isComposing: true（通常状態でも変換中シグナルなら拾わない）
    for (const key of ["F8", "F9", "Enter"] as const) {
      const ev = dispatchKey(view.contentDOM, key, { isComposing: true });
      expect(ev.defaultPrevented, `isComposing ${key}`).toBe(false);
    }

    // 2. keyCode: 229（Chromium IME シグナル）
    for (const key of ["F8", "F9", "Enter"] as const) {
      const ev = dispatchKey(view.contentDOM, key, { keyCode: 229 });
      expect(ev.defaultPrevented, `keyCode 229 ${key}`).toBe(false);
    }

    // 3. CodeMirror の compositionStarted（compositionstart 直後で DOM 変更前、view.composing が false の間も含む）
    act(() => {
      view.contentDOM.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    });
    expect(view.compositionStarted).toBe(true);
    for (const key of ["F8", "F9", "Enter"] as const) {
      const ev = dispatchKey(view.contentDOM, key);
      expect(ev.defaultPrevented, `compositionStarted ${key}`).toBe(false);
    }

    // 変換中のどのキーでもモード切替・余分な改行・リスト継続は起きていない。
    expect(settingsService.get().focusMode).toBe(false);
    expect(settingsService.get().typewriterMode).toBe(false);
    expect(view.state.doc.toString()).toBe(initial);

    // 確定して compositionend を終えると、F8 / F9 は通常どおりショートカットとして機能する（対照）。
    act(() => {
      view.dispatch({
        changes: { from: initial.length, to: initial.length, insert: "漢字" },
        selection: { anchor: initial.length + 2 },
        userEvent: "input.type.compose",
      });
      view.contentDOM.dispatchEvent(
        new CompositionEvent("compositionend", { data: "漢字", bubbles: true }),
      );
    });
    await tick();
    expect(view.compositionStarted).toBe(false);
    expect(view.state.doc.toString()).toBe("- 項目A漢字");

    const afterF8 = dispatchKey(view.contentDOM, "F8");
    expect(afterF8.defaultPrevented).toBe(true);
    expect(settingsService.get().focusMode).toBe(true);

    const afterF9 = dispatchKey(view.contentDOM, "F9");
    expect(afterF9.defaultPrevented).toBe(true);
    expect(settingsService.get().typewriterMode).toBe(true);
  });
});
