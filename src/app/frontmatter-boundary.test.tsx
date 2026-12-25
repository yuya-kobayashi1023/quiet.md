// @vitest-environment jsdom
/**
 * Editor の外に持つ Front Matter と、Editor の本文をつなぐ境目（#128）。
 * 閉じフェンスで終わる（末尾改行の無い）文書に本文を足しても、YAML を失わないことを App を通して確かめる。
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isolateHistory, redo, undo } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import { documentService } from "@/services/document-service";
import * as native from "@/services/native-bridge";
import { externalWrite, resetFallback, seedHistory } from "@/services/native-bridge/browser-fallback";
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

const PATH = "/notes/a.md";
let host: HTMLDivElement;
let root: Root;

const tick = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 10)));
const editorOf = () => EditorView.findFromDOM(host.querySelector<HTMLElement>(".pane .cm-editor")!)!;
const textOf = () => documentService.session?.text;

async function openApp(text: string) {
  externalWrite(PATH, text);
  await documentService.open(PATH);
  await act(async () => {
    root.render(<App />);
  });
  await tick();
}

/** 本文の末尾に 1 回の入力として足す。 */
async function type(text: string) {
  await act(async () => {
    const view = editorOf();
    view.dispatch({
      changes: { from: view.state.doc.length, insert: text },
      annotations: isolateHistory.of("full"),
    });
  });
}

async function run(command: (view: EditorView) => boolean) {
  await act(async () => {
    command(editorOf());
  });
}

async function saved() {
  await act(async () => {
    await documentService.save();
  });
  return (await native.readDocument(PATH)).content;
}

async function until<T>(find: () => T | null | undefined | false, label: string): Promise<T> {
  for (let i = 0; i < 100; i += 1) {
    const found = find();
    if (found) return found;
    await tick();
  }
  throw new Error(`待ちきれなかった: ${label}`);
}

async function click(el: HTMLElement) {
  await act(async () => {
    el.click();
  });
  await tick();
}

/** Command Palette の「変更履歴…」から、いちばん新しい版の全体を戻す。 */
async function restoreFirstVersion() {
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true }));
  });
  await click(
    await until(
      () => [...document.querySelectorAll<HTMLElement>(".palette-row")].find((r) => r.textContent === "変更履歴…"),
      "Command Palette の「変更履歴…」",
    ),
  );
  await click(await until(() => document.querySelector<HTMLElement>('[aria-label="変更履歴"] [role="option"]'), "版"));
  await until(() => host.querySelector('.compare [data-status="ready"], .compare[data-status="ready"]'), "比べる画面");
  await tick();
  await click([...host.querySelectorAll<HTMLElement>(".compare button")].find((b) => b.textContent === "この版に戻す")!);
  await until(() => !host.querySelector(".compare"), "比べる画面が閉じる");
}

/** メタデータの Raw を書き換える（利用者の入力と同じ input イベント）。 */
async function editRaw(value: string) {
  const summary = await until(() => host.querySelector<HTMLElement>('[aria-label="メタデータ"]'), "メタデータ");
  if (summary.getAttribute("aria-expanded") !== "true") await click(summary);
  await click([...host.querySelectorAll<HTMLElement>('[role="tab"]')].find((t) => t.textContent === "Raw")!);
  await act(async () => {
    const raw = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="YAML front matter"]')!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(raw, value);
    raw.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await tick();
}

describe("Front Matter と本文の境目（#128）", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    resetFallback();
    settingsService.update({ openLastNoteOnLaunch: false, lastWorkspace: null, viewMode: "write", autosave: false });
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
    externalWrite(PATH, "片付け");
    if (documentService.session?.saveState !== "clean") await documentService.reloadFromDisk();
    await documentService.close();
    settingsService.update({ autosave: true });
  });

  describe.each(["---", "..."])("閉じフェンス %s", (fence) => {
    const YAML = `---\ncustom: old # keep me\n${fence}`;

    it("AC-G-11 AC-G-12: 通常読込のあと 1 文字ずつ入力して保存しても、YAML が残る", async () => {
      await openApp(YAML);
      await type("a");
      expect(await saved()).toBe(`${YAML}\na`);
      await type("b");
      expect(await saved()).toBe(`${YAML}\nab`);
      // 区切りの改行は本文があるあいだだけ。Undo で開いたときの内容に戻る。
      await run(undo);
      expect(textOf()).toBe(`${YAML}\na`);
      await run(undo);
      expect(await saved()).toBe(YAML);
      await run(redo);
      await run(redo);
      expect(await saved()).toBe(`${YAML}\nab`);
    });
  });

  it("AC-G-11 AC-G-12: 末尾改行の無い版へ全体復元したあとも、入力・Undo・Redo で YAML が残る", async () => {
    const yaml = "---\ncustom: old # keep me\n---";
    await openApp("---\ncustom: new\n---\n本文");
    seedHistory(PATH, { at: Date.now() - 60_000, trigger: "save", content: yaml, hasBom: false, lineEnding: "lf" });
    await restoreFirstVersion();
    expect(textOf()).toBe(yaml);
    await type("a");
    await type("b");
    expect(await saved()).toBe(`${yaml}\nab`);
    await run(undo);
    await run(undo);
    expect(await saved()).toBe(yaml);
    await run(undo);
    expect(await saved()).toBe("---\ncustom: new\n---\n本文");
    await run(redo);
    expect(await saved()).toBe(yaml);
    await run(redo);
    await run(redo);
    expect(await saved()).toBe(`${yaml}\nab`);
  });

  it("AC-G-11: 本文に Front Matter を書いて閉じても、続きの入力で YAML が二重にならず、Undo で書く前に戻る", async () => {
    await openApp("");
    await type("---\nx: 1 # keep\n---");
    await type("\n");
    await type("b");
    expect(await saved()).toBe("---\nx: 1 # keep\n---\nb");
    await run(undo);
    await run(undo);
    expect(await saved()).toBe("---\nx: 1 # keep\n---");
    await run(undo);
    expect(await saved()).toBe("");
  });

  it("AC-G-11: 本文に書いた Front Matter を Raw で替えたあと、本文の入力が Raw の変更を消さない", async () => {
    await openApp("");
    await type("---\nx: 1\n---\nbody");
    await editRaw("x: 2 # new");
    expect(textOf()).toBe("---\nx: 2 # new\n---\nbody");
    expect(editorOf().state.doc.toString()).toBe("body");
    await type("!");
    expect(await saved()).toBe("---\nx: 2 # new\n---\nbody!");
    // Editor の外で替えた分は履歴に入らない。古い Undo で YAML を巻き戻したり二重にしたりしない。
    await run(undo);
    await run(undo);
    expect(await saved()).toContain("---\nx: 2 # new\n---\n");
  });

  it("AC-G-11: Raw に閉じフェンスを書いて境目が動いても、本文の入力で書いた分が消えない", async () => {
    await openApp("---\nx: 1\n---\nbody");
    await editRaw("x: 1\n---\nmoved");
    await type("!");
    expect(await saved()).toBe("---\nx: 1\n---\nmoved\n---\nbody!");
  });

  it("AC-G-11: Raw で境界を動かして保存したあと本文へ追記し、Undo・Redo しても行が消えない（#131）", async () => {
    const initial = "---\ncustom: keep\nmemo: precious\n---\nbody\nKEEP THIS LINE\nend";
    const moved = "---\ncustom: keep\n---\nmemo: precious\n---\nbody\nKEEP THIS LINE\nend";
    await openApp(initial);
    // 境界を動かす前の本文編集も、境界移動後の Undo で移った行を消さずに元へ戻せること。
    await type(" before");
    // 実入力と同じく、改行と `-` を 1 文字ずつ足して境界を動かす。
    await editRaw("custom: keep\n\nmemo: precious");
    await editRaw("custom: keep\n-\nmemo: precious");
    await editRaw("custom: keep\n--\nmemo: precious");
    await editRaw("custom: keep\n---\nmemo: precious");
    expect(await saved()).toBe(`${moved} before`);
    await type(" extra");
    expect(await saved()).toBe(`${moved} before extra`);
    await run(undo);
    expect(await saved()).toBe(`${moved} before`);
    await run(undo);
    expect(await saved()).toBe(moved);
    await run(redo);
    await run(redo);
    expect(await saved()).toBe(`${moved} before extra`);
  });

  it("AC-G-11: 履歴の全体復元後に Raw で境界を動かして保存し、本文追記・Undo・Redo しても行が消えない（#131）", async () => {
    const base = "---\ncustom: keep\nmemo: precious\n---\nbody\nKEEP THIS LINE\nend";
    const moved = "---\ncustom: keep\n---\nmemo: precious\n---\nbody\nKEEP THIS LINE\nend";
    await openApp("---\ncustom: other\n---\nother");
    seedHistory(PATH, { at: Date.now() - 60_000, trigger: "save", content: base, hasBom: false, lineEnding: "lf" });
    await restoreFirstVersion();
    expect(textOf()).toBe(base);
    await editRaw("custom: keep\n---\nmemo: precious");
    expect(await saved()).toBe(moved);
    await type(" extra");
    expect(await saved()).toBe(`${moved} extra`);
    await run(undo);
    expect(await saved()).toBe(moved);
    await run(undo);
    expect(await saved()).toBe(base);
    await run(redo);
    expect(await saved()).toBe(moved);
    await run(redo);
    expect(await saved()).toBe(`${moved} extra`);
  });

  it("AC-G-12: 末尾改行の無い文書を Raw で替えても末尾改行を足さず、続きの入力で YAML が残る", async () => {
    await openApp("---\nx: 1\n---");
    await editRaw("x: 2");
    expect(await saved()).toBe("---\nx: 2\n---");
    await type("a");
    await type("b");
    expect(await saved()).toBe("---\nx: 2\n---\nab");
  });

  it("AC-G-11 AC-C-2: IME の変換中に保存しても、末尾改行の無い YAML が残る", async () => {
    await openApp("---\nx: 1\n---");
    const view = editorOf();
    await act(async () => {
      view.contentDOM.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      view.dispatch({ changes: { from: 0, insert: "か" }, userEvent: "input.type.compose" });
    });
    expect(await saved()).toBe("---\nx: 1\n---\nか");
    await act(async () => {
      view.dispatch({ changes: { from: 0, to: 1, insert: "化" }, userEvent: "input.type.compose" });
      view.contentDOM.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    });
    await tick();
    expect(await saved()).toBe("---\nx: 1\n---\n化");
  });

  it("AC-G-11: 外部変更で読み直した文書では、前の文書の境目を引き継がない", async () => {
    await openApp("---\nx: 1\n---");
    await type("a");
    expect(await saved()).toBe("---\nx: 1\n---\na");
    externalWrite(PATH, "---\nx: 1\n---\n");
    await act(async () => {
      await documentService.reloadFromDisk();
    });
    await tick();
    await type("b");
    expect(textOf()).toBe("---\nx: 1\n---\nb");
    await run(undo);
    expect(textOf()).toBe("---\nx: 1\n---\n");
  });
});
