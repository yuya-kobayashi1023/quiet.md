// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { detectFrontmatter } from "@/domain/document/frontmatter-slice";
import { generateLargeMarkdown } from "@/domain/document/large-doc-fixture";
import {
  getMarkdownRenderStats,
  resetMarkdownRenderCache,
} from "@/domain/document/markdown";
import { Editor } from "@/features/editor/Editor";
import { coreExtensions } from "@/features/editor/extensions";
import { handleFullWidth } from "@/features/editor/fullwidth-input";
import {
  getLiveDecorateCount,
  liveMarkdown,
  resetLiveDecorateCount,
} from "@/features/editor/live-markdown";
import { Preview } from "./Preview";

describe("長文 Markdown 編集の決定論的回帰ガード", () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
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

  it("1万行文書での連続入力中は Preview の再パースが 0 回に抑えられ、確定後に 1 セクションだけ更新される", () => {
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
      slice.body.split("\n").findIndex((l) => l.includes("セクション 50 の前提条件を確認する")) + 1;
    expect(onToggleTask).toHaveBeenCalledWith(expectedTaskLine);

    // コードブロック（.code-block > pre[data-source-line]）もセクションオフセットを足すと実本文の行に一致する。
    const pre = section50.querySelector<HTMLElement>("pre[data-source-line]");
    expect(pre).not.toBeNull();
    const resolvedPreLine = Number(pre!.dataset.sourceLine) + section50Offset;
    expect(body.split("\n")[resolvedPreLine - 1]).toMatch(/^```/);

    // 文書切替（documentKey 変更）時はデバウンスを待たず即時描画される。
    renderPreview("# 別ノートへ切替\n\n" + body, "2:/notes/other.md");
    expect(host.textContent).toContain("別ノートへ切替");
  });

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
});
