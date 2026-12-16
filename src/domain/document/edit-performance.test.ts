import { describe, expect, it, vi } from "vitest";
import {
  countCharacters,
  countWords,
  derivedStatsDelayMs,
  LARGE_DOC_THRESHOLD,
  MEDIUM_DOC_THRESHOLD,
  previewDelayMs,
  SHORT_DOC_THRESHOLD,
} from "./edit-performance";
import { detectFrontmatter } from "./frontmatter-slice";
import { extractHeadings, getHeadingsRenderStats, resetHeadingsCache } from "./headings";
import { generateLargeMarkdown, generateManyHeadingsMarkdown } from "./large-doc-fixture";
import {
  getMarkdownRenderStats,
  HEADING_ID_PREFIX,
  renderMarkdown,
  renderMarkdownSections,
  resetMarkdownRenderCache,
} from "./markdown";
import { splitMarkdownSections } from "./markdown-sections";

describe("適応デバウンス方針（edit-performance）", () => {
  it("通常サイズの文書は 0ms で即時更新を維持する", () => {
    expect(previewDelayMs(0)).toBe(0);
    expect(previewDelayMs(SHORT_DOC_THRESHOLD - 1)).toBe(0);
    expect(derivedStatsDelayMs(0)).toBe(0);
    expect(derivedStatsDelayMs(SHORT_DOC_THRESHOLD - 1)).toBe(0);
  });

  it("文書サイズが大きくなるほど段階的にデバウンスが広がる", () => {
    const shortDelay = previewDelayMs(SHORT_DOC_THRESHOLD - 1);
    const mediumDelay = previewDelayMs(SHORT_DOC_THRESHOLD);
    const largeDelay = previewDelayMs(MEDIUM_DOC_THRESHOLD);
    const veryLargeDelay = previewDelayMs(LARGE_DOC_THRESHOLD);

    expect(shortDelay).toBe(0);
    expect(mediumDelay).toBeGreaterThan(shortDelay);
    expect(largeDelay).toBeGreaterThan(mediumDelay);
    expect(veryLargeDelay).toBeGreaterThan(largeDelay);

    expect(derivedStatsDelayMs(SHORT_DOC_THRESHOLD)).toBeGreaterThan(0);
    expect(derivedStatsDelayMs(MEDIUM_DOC_THRESHOLD)).toBeGreaterThanOrEqual(
      derivedStatsDelayMs(SHORT_DOC_THRESHOLD),
    );
    expect(derivedStatsDelayMs(LARGE_DOC_THRESHOLD)).toBeGreaterThanOrEqual(
      derivedStatsDelayMs(MEDIUM_DOC_THRESHOLD),
    );
  });
});

describe("ゼロ割当カウント（countCharacters / countWords）", () => {
  const samples = [
    "",
    "   \t\r\n　\u00a0  ",
    "Hello, world! It's a test-case with 123_456.",
    "静かな Markdown エディタ。\n全角　空白と\tタブを含む文章。",
    generateLargeMarkdown({ sections: 8, frontmatter: false }),
  ];

  it("従来の正規表現実装と完全に一致する", () => {
    for (const sample of samples) {
      const expectedChars = sample.replace(/\s/g, "").length;
      const expectedWords = (sample.trim().match(/[A-Za-z0-9_'-]+|[぀-ヿ㐀-鿿]/g) ?? []).length;
      expect(countCharacters(sample)).toBe(expectedChars);
      expect(countWords(sample)).toBe(expectedWords);
    }
  });
});

describe("セクション分割レンダリングの意味等価性とキャッシュ", () => {
  it("コードフェンス内の # や同名見出し・表・タスクリストでも単一パス描画と一致する", () => {
    const doc = [
      "# 先頭タイトル",
      "",
      "日本語の段落で",
      "改行を挟む例。",
      "",
      "## 共通見出し",
      "",
      "```bash",
      "# これはコードブロック内のコメントであり見出しではない",
      "echo hello",
      "```",
      "",
      "- [ ] 未完了タスク",
      "- [x] 完了タスク",
      "",
      "| A | B |",
      "| --- | --- |",
      "| 1 | 2 |",
      "",
      "## 共通見出し",
      "",
      "> 引用ブロック",
      "> 2 行目",
    ].join("\n");

    const single = renderMarkdown(doc, { sourceLines: true, copyButtons: true });
    const sections = renderMarkdownSections(doc, { sourceLines: true, copyButtons: true });

    expect(sections.length).toBeGreaterThan(1);
    const combinedHtml = sections.map((s) => s.html).join("\n");
    // 同名見出しの連番 id が単一パスと同じく振る舞う。
    expect(combinedHtml).toContain(`id="${HEADING_ID_PREFIX}共通見出し"`);
    expect(combinedHtml).toContain(`id="${HEADING_ID_PREFIX}共通見出し-1"`);
    // コードブロック内のコメントが見出しとして誤分割されていない。
    expect(combinedHtml).toContain("# これはコードブロック内のコメントであり見出しではない");
    // CJK soft break が単一パスと同じく詰められる。
    expect(combinedHtml).toContain("日本語の段落で改行を挟む例。");
    expect(single.html).toContain("日本語の段落で改行を挟む例。");
  });

  it("リンク参照定義や脚注を含む文書は安全に単一セクションへフォールバックする", () => {
    const withRef = "# Title\n\nSee [Quiet][q].\n\n## Next\n\n[q]: https://example.com\n";
    expect(splitMarkdownSections(withRef)).toHaveLength(1);
    const rendered = renderMarkdownSections(withRef);
    expect(rendered[0]!.html).toContain('href="https://example.com"');

    const withFootnote = "# Title\n\nText[^1]\n\n## Footnotes\n\n[^1]: Note\n";
    expect(splitMarkdownSections(withFootnote)).toHaveLength(1);
  });

  it("div 内やリスト内のフェンスに続くコードフェンス内の # や引用内の定義参照でも全文解析へフォールバックする", () => {
    const htmlFenceDoc = [
      "## 先頭",
      "",
      "<div>",
      "```",
      "</div>",
      "",
      "```",
      "# 見出しではないコメント",
      "```",
    ].join("\n");
    expect(splitMarkdownSections(htmlFenceDoc)).toHaveLength(1);
    const htmlFenceSingle = renderMarkdown(htmlFenceDoc).html;
    const htmlFenceSections = renderMarkdownSections(htmlFenceDoc).map((s) => s.html).join("\n");
    expect(htmlFenceSections).toBe(htmlFenceSingle);
    expect(htmlFenceSections).not.toContain("<h1");
    expect(htmlFenceSections).toContain("# 見出しではないコメント");

    const listFenceDoc = [
      "## 先頭",
      "",
      "- item",
      "  ```",
      "  in list",
      "",
      "```",
      "# リスト後フェンス内のコメント",
      "```",
    ].join("\n");
    expect(splitMarkdownSections(listFenceDoc)).toHaveLength(1);
    const listFenceSingle = renderMarkdown(listFenceDoc).html;
    const listFenceSections = renderMarkdownSections(listFenceDoc).map((s) => s.html).join("\n");
    expect(listFenceSections).toBe(listFenceSingle);
    expect(listFenceSections).not.toContain("<h1");
    expect(listFenceSections).toContain("# リスト後フェンス内のコメント");

    const quotedRefDoc = [
      "> [q]: https://example.com",
      "",
      "## Next",
      "",
      "See [Quiet][q].",
    ].join("\n");
    expect(splitMarkdownSections(quotedRefDoc)).toHaveLength(1);
    const quotedRefSingle = renderMarkdown(quotedRefDoc).html;
    const quotedRefSections = renderMarkdownSections(quotedRefDoc).map((s) => s.html).join("\n");
    expect(quotedRefSections).toBe(quotedRefSingle);
    expect(quotedRefSections).toContain('href="https://example.com"');

    const listRefDoc = [
      "- [q]: https://example.org",
      "",
      "## Next",
      "",
      "See [Quiet][q].",
    ].join("\n");
    expect(splitMarkdownSections(listRefDoc)).toHaveLength(1);
    const listRefSections = renderMarkdownSections(listRefDoc).map((s) => s.html).join("\n");
    expect(listRefSections).toContain('href="https://example.org"');

    // エスケープした閉じ角括弧やバックスラッシュを含む参照定義も全文解析へフォールバックする。
    const escapedBracketRef = [
      "[a\\]b]: https://example.com/escaped",
      "",
      "## Title",
      "",
      "[text][a\\]b]",
    ].join("\n");
    expect(splitMarkdownSections(escapedBracketRef)).toHaveLength(1);
    expect(renderMarkdownSections(escapedBracketRef).map((s) => s.html).join("\n")).toBe(
      renderMarkdown(escapedBracketRef).html,
    );
    expect(renderMarkdownSections(escapedBracketRef)[0]!.html).toContain(
      'href="https://example.com/escaped"',
    );

    const quotedEscapedRef = [
      "> [a\\\\]: https://example.com/backslash",
      "",
      "## Title",
      "",
      "[text][a\\\\]",
    ].join("\n");
    expect(splitMarkdownSections(quotedEscapedRef)).toHaveLength(1);
    expect(renderMarkdownSections(quotedEscapedRef).map((s) => s.html).join("\n")).toBe(
      renderMarkdown(quotedEscapedRef).html,
    );
  });

  it("リスト記号と空白の反復（ReDoS パターン）でも線形時間で分割判定が完了する", () => {
    // 実時間ではなく文字走査回数（charCodeAt 呼び出し数）で線形性を確かめる（G-023 は決定論的）。
    const countScans = (n: number): number => {
      const pathological = "-  ".repeat(n) + "end\n";
      const spy = vi.spyOn(String.prototype, "charCodeAt");
      try {
        expect(splitMarkdownSections(pathological)).toHaveLength(1);
        return spy.mock.calls.length;
      } finally {
        spy.mockRestore();
      }
    };
    const small = countScans(2000);
    const large = countScans(8000);
    expect(small).toBeGreaterThan(0);
    // 入力 4 倍で走査回数もほぼ 4 倍（二乗なら 16 倍）。定数項の分を見込んで 5 倍未満とする。
    expect(large / small).toBeLessThan(5);
  });

  it("513 見出しの文書（LRU 容量 512 境界超過）で 1 セクション編集してもキャッシュスラッシングせず再パースは 1 回だけ", () => {
    const doc = generateManyHeadingsMarkdown(513);
    expect(splitMarkdownSections(doc)).toHaveLength(513);

    resetMarkdownRenderCache();
    const initial = renderMarkdownSections(doc, { sourceLines: true, copyButtons: true });
    expect(initial).toHaveLength(513);
    const afterInitial = getMarkdownRenderStats();
    expect(afterInitial.parses).toBe(513);

    // 1 セクションだけ変更しても、残り 512 セクションがキャッシュヒットする（全件再解析しない）。
    const edited = doc.replace("本文段落 250 の内容です。", "本文段落 250 を更新しました。");
    const next = renderMarkdownSections(edited, { sourceLines: true, copyButtons: true });
    const afterEdit = getMarkdownRenderStats();
    expect(next).toHaveLength(513);
    expect(afterEdit.parses - afterInitial.parses).toBe(1);
    expect(afterEdit.cacheHits - afterInitial.cacheHits).toBe(512);

    // extractHeadings でも同様に 513 見出し境界で全件再解析しない。
    resetHeadingsCache();
    const firstHeadings = extractHeadings(doc);
    expect(firstHeadings).toHaveLength(513);
    const afterFirstHeadings = getHeadingsRenderStats();
    const secondHeadings = extractHeadings(edited);
    const afterSecondHeadings = getHeadingsRenderStats();
    expect(secondHeadings).toHaveLength(513);
    expect(afterSecondHeadings.parses - afterFirstHeadings.parses).toBe(1);
    expect(afterSecondHeadings.cacheHits - afterFirstHeadings.cacheHits).toBe(512);
  });

  it(
    "1万行ベンチ文書で 1 セクション編集時は未編集セクションがキャッシュヒットし再パースは 1 回だけ",
    () => {
      const doc = generateLargeMarkdown();
      const body = detectFrontmatter(doc).body;

      resetMarkdownRenderCache();
      const initial = renderMarkdownSections(body, {
        baseDir: "/notes",
        sourceLines: true,
        copyButtons: true,
      });
      expect(initial.length).toBeGreaterThan(100);

      const afterInitial = getMarkdownRenderStats();
      expect(afterInitial.parses).toBe(initial.length);

      // セクション 1 に行追加を含む編集を加える（後続全セクションの開始行が +2 ずれる）。
      const pos = body.indexOf("静かなエディタ");
      const edited = body.slice(0, pos) + "追記行1\n追記行2\n" + body.slice(pos);

      const next = renderMarkdownSections(edited, {
        baseDir: "/notes",
        sourceLines: true,
        copyButtons: true,
      });
      const afterEdit = getMarkdownRenderStats();

      expect(next.length).toBe(initial.length);
      // 編集された 1 セクションだけが再パースされ、残りの全セクションはキャッシュヒットする。
      expect(afterEdit.parses - afterInitial.parses).toBe(1);
      expect(afterEdit.cacheHits - afterInitial.cacheHits).toBe(initial.length - 1);
      // 後続セクションの startLine は +2 行ずれるが HTML 文字列自体は参照同一で再利用される。
      expect(next[2]!.startLine).toBe(initial[2]!.startLine + 2);
      expect(next[2]!.html).toBe(initial[2]!.html);
    },
    20_000,
  );

  it(
    "1万行ベンチ文書で extractHeadings も編集された 1 セクションだけを再パースする",
    () => {
      const doc = generateLargeMarkdown();
      const body = detectFrontmatter(doc).body;

      resetHeadingsCache();
      const first = extractHeadings(body);
      const afterFirst = getHeadingsRenderStats();
      expect(first.length).toBe(161);

      const pos = body.indexOf("静かなエディタ");
      const edited = body.slice(0, pos) + "追記テキスト" + body.slice(pos);
      const second = extractHeadings(edited);
      const afterSecond = getHeadingsRenderStats();

      expect(second.length).toBe(first.length);
      expect(afterSecond.parses - afterFirst.parses).toBe(1);
      expect(afterSecond.cacheHits - afterFirst.cacheHits).toBe(afterFirst.parses - 1);
      // セクション 2 以降の見出しオフセットが挿入文字数ぶん正確にずれる。
      const inserted = "追記テキスト".length;
      expect(second[2]!.offset).toBe(first[2]!.offset + inserted);
    },
    20_000,
  );
});
