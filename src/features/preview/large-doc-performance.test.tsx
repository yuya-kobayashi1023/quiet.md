// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { undo } from "@codemirror/commands";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { detectFrontmatter } from "@/domain/document/frontmatter-slice";
import { generateLargeMarkdown } from "@/domain/document/large-doc-fixture";
import {
  getMarkdownRenderStats,
  resetMarkdownRenderCache,
} from "@/domain/document/markdown";
import { toggleTaskLine } from "@/domain/document/task-list";
import { Editor } from "@/features/editor/Editor";
import { coreExtensions } from "@/features/editor/extensions";
import { handleFullWidth } from "@/features/editor/fullwidth-input";
import {
  getLiveDecorateCount,
  liveMarkdown,
  resetLiveDecorateCount,
} from "@/features/editor/live-markdown";
import { applyReloadCarry, captureReloadCarry, type ReloadCarry } from "@/features/editor/reload-carry";
import { AUTOSAVE_DELAY, DocumentService } from "@/services/document-service";
import * as native from "@/services/native-bridge";
import { externalWrite, resetFallback, setFallbackDelay } from "@/services/native-bridge/browser-fallback";
import { Preview } from "./Preview";

describe("長文 Markdown 編集の決定論的回帰ガード", () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    if (!Range.prototype.getClientRects) {
      Range.prototype.getClientRects = () => ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }) as unknown as DOMRectList;
    }
    if (!Range.prototype.getBoundingClientRect) {
      Range.prototype.getBoundingClientRect = () => new DOMRect();
    }
    host = document.createElement("div");
    document.body.appendChild(host);
    resetMarkdownRenderCache();
    resetLiveDecorateCount();
  });

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    host.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("短い文書では Preview がデバウンスなしで即時更新される", () => {
    vi.useFakeTimers();
    root = createRoot(host);
    const props = {
      documentKey: "1:/notes/short.md",
      title: "short",
      frontmatterRaw: null,
      baseDir: "/notes",
      typeface: "sans" as const,
      copyButtons: true,
      onOpenDocument: vi.fn(),
      onToggleTask: vi.fn(),
    };

    act(() => {
      root!.render(<Preview {...props} body="# 初期" />);
    });
    expect(host.textContent).toContain("初期");

    // タイマーを進めなくても即時反映されること。
    act(() => {
      root!.render(<Preview {...props} body="# 即時反映" />);
    });
    expect(host.textContent).toContain("即時反映");
  });

  it(
    "1万行文書での連続入力中は Preview の再パースが 0 回に抑えられ、確定後に 1 セクションだけ更新される",
    () => {
      vi.useFakeTimers();
      const doc = generateLargeMarkdown();
      const slice = detectFrontmatter(doc);
      const onToggleTask = vi.fn();
      root = createRoot(host);

      const renderPreview = (body: string, documentKey = "1:/notes/bench.md") => {
        act(() => {
          root!.render(
            <Preview
              documentKey={documentKey}
              title="bench"
              body={body}
              frontmatterRaw={slice.raw}
              baseDir="/notes"
              typeface="sans"
              copyButtons
              onOpenDocument={vi.fn()}
              onToggleTask={onToggleTask}
            />,
          );
        });
      };

      let body = slice.body;
      renderPreview(body);
      const afterMount = getMarkdownRenderStats();
      const sectionsBefore = host.querySelectorAll<HTMLElement>(".preview-section");
      expect(sectionsBefore.length).toBeGreaterThan(100);
      // 未編集セクション（セクション 50）の既存 DOM 要素を控えておく。
      const untouchedHeading = sectionsBefore[50]!.querySelector("h2");
      expect(untouchedHeading).not.toBeNull();

      // 10 回連続編集してもデバウンス時間内なら remark パースは 0 回。
      const editPos = body.indexOf("静かなエディタ");
      for (let i = 0; i < 10; i++) {
        body = body.slice(0, editPos + i) + "あ" + body.slice(editPos + i);
        renderPreview(body);
      }
      const duringTyping = getMarkdownRenderStats();
      expect(duringTyping.parses - afterMount.parses).toBe(0);

      // 適応デバウンス（450ms）経過後に 1 セクションだけ再パースされ、未編集 DOM は保たれる。
      act(() => {
        vi.advanceTimersByTime(450);
      });
      const afterSettle = getMarkdownRenderStats();
      expect(afterSettle.parses - duringTyping.parses).toBe(1);
      expect(afterSettle.cacheHits - duringTyping.cacheHits).toBe(sectionsBefore.length - 1);
      expect(host.querySelectorAll<HTMLElement>(".preview-section")[50]!.querySelector("h2")).toBe(
        untouchedHeading,
      );

      // 後続セクションのタスクリスト・コードブロック行番号が絶対行番号へ正しく解決される。
      const section50 = host.querySelectorAll<HTMLElement>(".preview-section")[50]!;
      const section50Offset = Number(section50.dataset.sectionLineOffset);
      const checkbox = section50.querySelector<HTMLInputElement>('input[type="checkbox"]');
      expect(checkbox).not.toBeNull();
      act(() => {
        checkbox!.click();
      });
      const expectedTaskLine =
        slice.body.split("\n").findIndex((l) => l.includes("セクション 50 の前提条件を確認する")) +
        1;
      expect(onToggleTask).toHaveBeenCalledWith(expectedTaskLine, body);

      // コードブロック（.code-block > pre[data-source-line]）もセクションオフセットを足すと実本文の行に一致する。
      const pre = section50.querySelector<HTMLElement>("pre[data-source-line]");
      expect(pre).not.toBeNull();
      const resolvedPreLine = Number(pre!.dataset.sourceLine) + section50Offset;
      expect(body.split("\n")[resolvedPreLine - 1]).toMatch(/^```/);

      // 文書切替（documentKey 変更）時はデバウンス対象の長文でも待たずに即時描画される。
      renderPreview("# 別ノートへ切替\n\n" + "あ".repeat(20_000), "2:/notes/other.md");
      expect(host.textContent).toContain("別ノートへ切替");
    },
    20_000,
  );

  it("IME 変換中の連続更新で Editor.onChange は 0 回に抑えられ、compositionend で 1 回だけ確定同期される", () => {
    vi.useFakeTimers();
    const body = detectFrontmatter(generateLargeMarkdown({ sections: 20 })).body;
    const onChange = vi.fn();
    const onCursorChange = vi.fn();
    let editorView: EditorView | null = null;
    root = createRoot(host);

    act(() => {
      root!.render(
        <Editor
          documentKey="1:/notes/ime.md"
          initialText={body}
          fontSize={15}
          tabWidth={2}
          lineWrap
          spellCheck={false}
          halfWidthAscii
          halfWidthSeparators={false}
          onChange={onChange}
          onCursorChange={onCursorChange}
          onReady={(v) => {
            editorView = v;
          }}
        />,
      );
    });
    expect(editorView).not.toBeNull();
    onChange.mockClear();
    onCursorChange.mockClear();

    const pos = body.indexOf("静かなエディタ");
    // compositionstart 〜 15 回の変換中更新では onChange を呼ばない。
    editorView!.contentDOM.dispatchEvent(new Event("compositionstart"));
    const candidates = ["に", "にほ", "にほん", "にほんご", "日本語"];
    let prevLen = 0;
    for (let i = 0; i < 15; i++) {
      const nextText = candidates[i % candidates.length]!;
      editorView!.dispatch({
        changes: { from: pos, to: pos + prevLen, insert: nextText },
        selection: { anchor: pos + nextText.length },
        userEvent: "input.type.compose",
      });
      prevLen = nextText.length;
    }
    expect(onChange).toHaveBeenCalledTimes(0);

    // compositionend 後に確定した本文が 1 回だけ同期され、文字が欠落しない。
    editorView!.contentDOM.dispatchEvent(new Event("compositionend"));
    vi.advanceTimersByTime(10);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]![0]).toContain("日本語静かなエディタ");
  });

  it("compositionend の 0ms 同期より後に最後の compose トランザクションが届いても、次の入力や blur を待たずに同期される", () => {
    vi.useFakeTimers();
    const onChange = vi.fn();
    const onPendingChange = vi.fn();
    let editorView: EditorView | null = null;
    root = createRoot(host);
    act(() => {
      root!.render(
        <Editor
          documentKey="1:/notes/late-compose.md"
          initialText="静かなエディタ"
          fontSize={15}
          tabWidth={2}
          lineWrap
          spellCheck={false}
          halfWidthAscii
          halfWidthSeparators={false}
          onChange={onChange}
          onPendingChange={onPendingChange}
          onCursorChange={vi.fn()}
          onReady={(v) => {
            editorView = v;
          }}
        />,
      );
    });
    onChange.mockClear();

    // 確定のトランザクションより先に compositionend と 0ms 同期が済んでしまう順序。
    editorView!.contentDOM.dispatchEvent(new Event("compositionstart"));
    editorView!.contentDOM.dispatchEvent(new Event("compositionend"));
    vi.advanceTimersByTime(10);
    expect(onChange).toHaveBeenCalledTimes(0);

    editorView!.dispatch({
      changes: { from: 0, insert: "日本語" },
      selection: { anchor: 3 },
      userEvent: "input.type.compose",
    });
    expect(onPendingChange).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(10);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]![0]).toBe("日本語静かなエディタ");
  });

  it("通常文字入力時に fullwidth-input が全文の doc.toString() を生成しない", () => {
    const body = detectFrontmatter(generateLargeMarkdown({ sections: 10 })).body;
    const view = new EditorView({
      state: EditorState.create({ doc: body, extensions: coreExtensions() }),
      parent: host,
    });
    const toStringSpy = vi.spyOn(view.state.doc, "toString");
    const pos = body.indexOf("静かなエディタ");

    for (const ch of ["a", "b", "c", "あ", "漢", " "]) {
      handleFullWidth(view, pos, pos, ch, { ascii: true, separators: false });
    }
    expect(toStringSpy).toHaveBeenCalledTimes(0);
    view.destroy();
  });

  it("Mist Live は IME 変換中に装飾を再構築せず、ブロック再表示もキャッシュで 0 パースにする", () => {
    // CodeMirror の 20ms 構文解析予算が実時間（Date.now）で揺れないよう時計を固定する。
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-16T00:00:00Z"));
    const body = detectFrontmatter(generateLargeMarkdown({ sections: 20 })).body;
    const view = new EditorView({
      state: EditorState.create({
        doc: body,
        extensions: [...coreExtensions(), liveMarkdown({ baseDir: "/notes", openDocument: vi.fn() })],
      }),
      parent: host,
    });

    // 1. IME 変換中の装飾再構築は 0 回、compositionend で 1 回だけ再構築。
    const paraPos = body.indexOf("静かなエディタ");
    view.dispatch({ selection: { anchor: paraPos } });
    resetLiveDecorateCount();

    view.contentDOM.dispatchEvent(new Event("compositionstart"));
    for (let i = 0; i < 15; i++) {
      view.dispatch({
        changes: { from: paraPos, to: paraPos + (i > 0 ? 1 : 0), insert: "あ" },
        selection: { anchor: paraPos + 1 },
        userEvent: "input.type.compose",
      });
    }
    expect(getLiveDecorateCount()).toBe(0);

    view.contentDOM.dispatchEvent(new Event("compositionend"));
    expect(getLiveDecorateCount()).toBe(1);

    // 2. 既存のテーブル・コードブロックを出入りしてもキャッシュヒットし、再パースは 0 回。
    const statsBeforeToggle = getMarkdownRenderStats();
    const currentText = view.state.doc.toString();
    const tablePos = currentText.indexOf("| 項目 |");
    const codePos = currentText.indexOf("export interface SectionMetrics1");
    for (let i = 0; i < 10; i++) {
      view.dispatch({ selection: { anchor: tablePos, head: tablePos + 4 } });
      view.dispatch({ selection: { anchor: paraPos } });
      view.dispatch({ selection: { anchor: codePos, head: codePos + 6 } });
      view.dispatch({ selection: { anchor: paraPos } });
    }
    const statsAfterToggle = getMarkdownRenderStats();
    expect(statsAfterToggle.parses - statsBeforeToggle.parses).toBe(0);
    expect(statsAfterToggle.cacheHits - statsBeforeToggle.cacheHits).toBe(20);

    view.destroy();
  });

  it("IME 確定直後に次の compositionstart が来ても確定文字が即座に同期・保存され、通常確定は保存 1 回に保たれる", async () => {
    vi.useFakeTimers();
    setFallbackDelay(0);
    resetFallback();
    const service = new DocumentService();
    await service.open("/notes/a.md");
    const saveSpy = vi.spyOn(native, "saveDocument");
    let editorView: EditorView | null = null;
    root = createRoot(host);

    const renderEditor = () => {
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
              editorView = v;
            }}
          />,
        );
      });
    };

    renderEditor();
    expect(editorView).not.toBeNull();

    // 1. 通常の確定では保存がちょうど 1 回だけ走る。
    const endPos = editorView!.state.doc.length;
    editorView!.contentDOM.dispatchEvent(new Event("compositionstart"));
    editorView!.dispatch({
      changes: { from: endPos, to: endPos, insert: "通常確定" },
      selection: { anchor: endPos + 4 },
      userEvent: "input.type.compose",
    });
    editorView!.contentDOM.dispatchEvent(new Event("compositionend"));
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DELAY + 100);
    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect(service.session?.saveState).toBe("clean");
    expect((await native.readDocument("/notes/a.md")).content).toContain("通常確定");

    saveSpy.mockClear();

    // 2. 変換確定の直後（0ms タイマー発火前）に次の compositionstart が来ても、
    //    確定済み文字が先へサービスに渡り、800ms 後に保存される。
    const pos2 = editorView!.state.doc.length;
    editorView!.contentDOM.dispatchEvent(new Event("compositionstart"));
    editorView!.dispatch({
      changes: { from: pos2, to: pos2, insert: "確定分" },
      selection: { anchor: pos2 + 3 },
      userEvent: "input.type.compose",
    });
    editorView!.contentDOM.dispatchEvent(new Event("compositionend"));
    // 0ms タイマーが走る前に次の変換が開始される。
    editorView!.contentDOM.dispatchEvent(new Event("compositionstart"));

    expect(service.session?.text).toContain("確定分");
    expect(service.session?.saveState).toBe("dirty");

    await vi.advanceTimersByTimeAsync(800);
    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect((await native.readDocument("/notes/a.md")).content).toContain("確定分");
  });

  it("IME 変換中（未確定）および確定直後の同期待ち中に外部変更が来ても自動再読込せず conflict で保護し、切替でも失わない", async () => {
    vi.useFakeTimers();
    setFallbackDelay(0);
    resetFallback();
    const service = new DocumentService();
    await service.open("/notes/a.md");
    let editorView: EditorView | null = null;
    let carry: ReloadCarry | null = null;
    root = createRoot(host);

    const renderWithReload = () => {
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
              editorView = v;
              if (carry && carry.loadId === state.loadId) {
                applyReloadCarry(v, carry, null);
                carry = null;
              }
            }}
            onDispose={(v) => {
              const next = service.store.get();
              if (next.session?.path === "/notes/a.md" && next.loadId !== state.loadId) {
                carry = captureReloadCarry(v, {
                  path: "/notes/a.md",
                  loadId: next.loadId,
                  scrollTop: 0,
                });
              }
            }}
          />,
        );
      });
    };

    renderWithReload();
    const loadIdBefore = service.store.get().loadId;

    // 1. 変換中（未確定）に外部変更が届いても黙って再読込されず conflict になる。
    const pos = editorView!.state.doc.length;
    editorView!.contentDOM.dispatchEvent(new Event("compositionstart"));
    editorView!.dispatch({
      changes: { from: pos, to: pos, insert: "未確定テキスト" },
      selection: { anchor: pos + 7 },
      userEvent: "input.type.compose",
    });

    externalWrite("/notes/a.md", "外部からの変更1\n");
    await service.handleExternalChange("/notes/a.md", await native.documentRevision("/notes/a.md"));
    expect(service.store.get().loadId).toBe(loadIdBefore);
    expect(service.session?.saveState).toBe("conflict");
    expect(service.session?.text).toContain("未確定テキスト");

    // 競合をディスク再読込（PR #39 の位置復元）で解消したとき、旧本文で上書きされない。
    await service.reloadFromDisk();
    renderWithReload();
    await vi.advanceTimersByTimeAsync(100);
    expect(service.session?.saveState).toBe("clean");
    expect(service.session?.text).toBe("外部からの変更1\n");
    expect(editorView!.state.doc.toString()).toBe("外部からの変更1\n");

    // 2. compositionend 直後の 0ms 同期待ち中に外部変更が届いても自動再読込されない。
    const loadId2 = service.store.get().loadId;
    const pos2 = editorView!.state.doc.length;
    editorView!.contentDOM.dispatchEvent(new Event("compositionstart"));
    editorView!.dispatch({
      changes: { from: pos2, to: pos2, insert: "確定直後" },
      selection: { anchor: pos2 + 4 },
      userEvent: "input.type.compose",
    });
    editorView!.contentDOM.dispatchEvent(new Event("compositionend"));

    externalWrite("/notes/a.md", "外部からの変更2\n");
    await service.handleExternalChange("/notes/a.md", await native.documentRevision("/notes/a.md"));
    expect(service.store.get().loadId).toBe(loadId2);
    expect(service.session?.saveState).toBe("conflict");
    expect(service.session?.text).toContain("確定直後");

    // 3. 変換中（未確定）のまま別ノートへ切り替えても未確定文字が保存されて残る。
    await service.reloadFromDisk();
    renderWithReload();
    const pos3 = editorView!.state.doc.length;
    editorView!.contentDOM.dispatchEvent(new Event("compositionstart"));
    editorView!.dispatch({
      changes: { from: pos3, to: pos3, insert: "切替前未確定" },
      selection: { anchor: pos3 + 6 },
      userEvent: "input.type.compose",
    });
    await service.open("/notes/b.md");
    expect((await native.readDocument("/notes/a.md")).content).toContain("切替前未確定");
  });

  it("長文で先頭改行から 150ms 以内にタスク B をクリックしてもタスク A を誤反転せず再描画し、チェック直後の Undo でも表示が同期する", () => {
    vi.useFakeTimers();
    const padding = "あ".repeat(16_000);
    const initialBody = `# タスク試験\n\n- [ ] タスクA\n- [ ] タスクB\n\n${padding}\n`;
    const editorHost = document.createElement("div");
    const previewHost = document.createElement("div");
    host.append(editorHost, previewHost);

    let currentBody = initialBody;
    const previewRoot = createRoot(previewHost);

    const view = new EditorView({
      state: EditorState.create({
        doc: initialBody,
        extensions: [
          ...coreExtensions(),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) {
              currentBody = update.state.doc.toString();
              renderPreview();
            }
          }),
        ],
      }),
      parent: editorHost,
    });

    const toggleTask = (line: number, expectedBody?: string) => {
      const doc = view.state.doc;
      if (expectedBody !== undefined && doc.toString() !== expectedBody) return;
      const target = doc.line(Math.min(Math.max(line, 1), doc.lines));
      const toggled = toggleTaskLine(target.text);
      if (toggled == null) return;
      let at = 0;
      while (at < toggled.length && toggled[at] === target.text[at]) at++;
      if (at === toggled.length) return;
      view.dispatch({
        changes: { from: target.from + at, to: target.from + at + 1, insert: toggled[at] },
      });
    };

    const renderPreview = () => {
      act(() => {
        previewRoot.render(
          <Preview
            documentKey="1:/notes/tasks.md"
            title="tasks"
            body={currentBody}
            frontmatterRaw={null}
            baseDir="/notes"
            typeface="sans"
            copyButtons
            onOpenDocument={vi.fn()}
            onToggleTask={toggleTask}
          />,
        );
      });
    };

    try {
      renderPreview();
      const boxesBefore = previewHost.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
      expect(boxesBefore).toHaveLength(2);

      // 1. 先頭に改行を足し、デバウンス（150ms）未満で旧描画のタスク B をクリックする。
      view.dispatch({ changes: { from: 0, to: 0, insert: "\n" } });
      const staleTaskB = previewHost.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[1]!;
      act(() => {
        staleTaskB.click();
      });

      // 古い行番号でタスク A が反転してはならない。かつ最新本文で再描画されていること。
      expect(view.state.doc.toString()).toContain("- [ ] タスクA");
      expect(view.state.doc.toString()).toContain("- [ ] タスクB");
      const boxesAfterReject = previewHost.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
      expect(boxesAfterReject[0]!.checked).toBe(false);
      expect(boxesAfterReject[1]!.checked).toBe(false);
      // 再描画されたタスク B の行番号が最新（5 行目）へ更新されている。
      expect(boxesAfterReject[1]!.getAttribute("data-task-line")).toBe("5");

      // 2. 最新状態のタスク B をクリックしてチェックし、直後に Undo する。
      act(() => {
        boxesAfterReject[1]!.click();
      });
      expect(view.state.doc.toString()).toContain("- [x] タスクB");

      // チェック直後（デバウンス完了前）に Undo する。
      act(() => {
        undo(view);
      });
      act(() => {
        vi.advanceTimersByTime(300);
      });
      expect(view.state.doc.toString()).toContain("- [ ] タスクB");
      const boxesAfterUndo = previewHost.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
      expect(boxesAfterUndo[1]!.checked).toBe(false);
    } finally {
      act(() => previewRoot.unmount());
      view.destroy();
    }
  });

  it("IME 変換途中の flush 保存後に同じ変換で後続入力しても再 dirty 化され、外部変更や遅延 IO 切替で失われない", async () => {
    vi.useFakeTimers();
    setFallbackDelay(0);
    resetFallback();
    const service = new DocumentService();
    await service.open("/notes/a.md");
    let editorView: EditorView | null = null;
    root = createRoot(host);

    const renderEditor = () => {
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
              editorView = v;
            }}
          />,
        );
      });
    };

    renderEditor();
    const loadId1 = service.store.get().loadId;
    const basePos = editorView!.state.doc.length;

    // 1. 変換中「き」→ window blur 相当の flush() で途中保存完了（clean）→ 同じ変換を「今日」へ更新。
    editorView!.contentDOM.dispatchEvent(new Event("compositionstart"));
    editorView!.dispatch({
      changes: { from: basePos, to: basePos, insert: "き" },
      selection: { anchor: basePos + 1 },
      userEvent: "input.type.compose",
    });
    await service.flush();
    expect(service.session?.saveState).toBe("clean");
    expect((await native.readDocument("/notes/a.md")).content).toContain("き");

    editorView!.dispatch({
      changes: { from: basePos, to: basePos + 1, insert: "今日" },
      selection: { anchor: basePos + 2 },
      userEvent: "input.type.compose",
    });
    expect(service.session?.saveState).toBe("dirty");

    // そのまま外部変更が届いても自動再読込されず conflict で「今日」を守る。
    externalWrite("/notes/a.md", "outside\n");
    await service.handleExternalChange("/notes/a.md", await native.documentRevision("/notes/a.md"));
    expect(service.store.get().loadId).toBe(loadId1);
    expect(service.session?.saveState).toBe("conflict");
    expect(service.session?.text).toContain("今日");

    // 2. compositionend 直後（0ms タイマー前）でも同様に外部変更で自動再読込されない。
    await service.reloadFromDisk();
    renderEditor();
    const loadId2 = service.store.get().loadId;
    const basePos2 = editorView!.state.doc.length;
    editorView!.contentDOM.dispatchEvent(new Event("compositionstart"));
    editorView!.dispatch({
      changes: { from: basePos2, to: basePos2, insert: "き" },
      selection: { anchor: basePos2 + 1 },
      userEvent: "input.type.compose",
    });
    await service.flush();
    editorView!.dispatch({
      changes: { from: basePos2, to: basePos2 + 1, insert: "今日" },
      selection: { anchor: basePos2 + 2 },
      userEvent: "input.type.compose",
    });
    editorView!.contentDOM.dispatchEvent(new Event("compositionend"));
    externalWrite("/notes/a.md", "outside2\n");
    await service.handleExternalChange("/notes/a.md", await native.documentRevision("/notes/a.md"));
    expect(service.store.get().loadId).toBe(loadId2);
    expect(service.session?.saveState).toBe("conflict");
    expect(service.session?.text).toContain("今日");

    // 3. 10ms IO 遅延で open("/notes/b.md") 開始 1ms 後に同じ変換を「き」→「今日」へ更新しても「今日」が保存される。
    await service.reloadFromDisk();
    renderEditor();
    const basePos3 = editorView!.state.doc.length;
    editorView!.contentDOM.dispatchEvent(new Event("compositionstart"));
    editorView!.dispatch({
      changes: { from: basePos3, to: basePos3, insert: "き" },
      selection: { anchor: basePos3 + 1 },
      userEvent: "input.type.compose",
    });
    setFallbackDelay(10);
    const switching = service.open("/notes/b.md");
    await vi.advanceTimersByTimeAsync(1);
    editorView!.dispatch({
      changes: { from: basePos3, to: basePos3 + 1, insert: "今日" },
      selection: { anchor: basePos3 + 2 },
      userEvent: "input.type.compose",
    });
    await vi.advanceTimersByTimeAsync(50);
    await switching;
    setFallbackDelay(0);
    expect(service.session?.path).toBe("/notes/b.md");
    expect((await native.readDocument("/notes/a.md")).content).toContain("今日");
  });
});
