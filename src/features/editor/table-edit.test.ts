// @vitest-environment jsdom
import { history, undo, redo } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, expect, it, vi } from "vitest";
import { emptyTable, parseTable } from "@/domain/document/table";
import { renderMarkdown } from "@/domain/document/markdown";
import { appCommands, type AppCommandActions } from "@/app/AppCommandPalette";
import { liveMarkdown } from "./live-markdown";
import { applyTable, canFormatTableAt, formatTableAt, tableAt } from "./table-edit";

let view: EditorView;
const openTable = vi.fn();
function setup(doc: string) {
  view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc,
      extensions: [
        history(),
        markdown({ base: markdownLanguage }),
        liveMarkdown({ baseDir: "/notes", openDocument: vi.fn(), openTable }),
      ],
    }),
  });
  return view.contentDOM;
}
afterEach(() => {
  view.destroy();
  openTable.mockClear();
});

const source = "A | B\n:- | -:\nX | Y";

it("Live のセルを押すと表の範囲とセル番号を渡す。原文はまだ変更しない", () => {
  const el = setup("前文\n\n" + source + "\n\n後文");
  const doc = view.state.doc;
  el.querySelectorAll("td")[1]!.click();
  expect(openTable).toHaveBeenCalledWith(
    expect.objectContaining({
      view,
      doc,
      cell: { row: 1, column: 1 },
      range: { from: 4, to: 4 + source.length },
    }),
  );
  expect(view.state.doc).toBe(doc);
});

it("ヘッダー・区切り・データ行から同じ表を編集でき、表の外やコード内は対象外", () => {
  setup(source + "\n\n~~~\n" + source + "\n~~~");
  for (const pos of [0, 6, source.length]) {
    expect(tableAt(view.state, pos)).toEqual({ from: 0, to: source.length });
  }
  expect(tableAt(view.state, source.length + 1)).toBeUndefined();
  expect(tableAt(view.state, source.length + 6)).toBeUndefined();
});

it("挿入は1操作で取り消し・やり直しでき、行途中や選択中の文字を消さない", () => {
  setup("前文\n後文");
  const doc = view.state.doc;
  const data = emptyTable();
  data.rows[0]![0] = "見出し";
  expect(applyTable({ view, doc, pos: 1 }, data)).toBe(true);
  expect(view.state.doc.toString()).toMatch(/^前文\n\n\| 見出し .*\n.*\n.*\n.*\n\n後文$/);
  expect(undo(view)).toBe(true);
  expect(view.state.doc.toString()).toBe("前文\n後文");
  expect(redo(view)).toBe(true);
  expect(view.state.doc.toString()).toContain("見出し");
});

it("ダイアログを開いた後に本文が変わった場合は置き換えない", () => {
  setup(source);
  const target = { view, doc: view.state.doc, pos: 0, range: tableAt(view.state, 0) };
  view.dispatch({ changes: { from: 0, insert: "更新\n" } });
  expect(applyTable(target, emptyTable())).toBe(false);
  expect(view.state.doc.toString()).toBe("更新\n" + source);
});

it("末尾に改行のない表も適用直後は表の状態を保ち、余分な改行を付けない", () => {
  const el = setup(source);
  const data = parseTable(source)!;
  data.rows[1]![1] = "更新";
  const target = { view, doc: view.state.doc, pos: 0, range: tableAt(view.state, 0) };
  expect(applyTable(target, data)).toBe(true);
  expect(el.querySelectorAll("td")[1]!.textContent).toBe("更新");
  expect(view.state.doc.toString().endsWith("\n")).toBe(false);
  undo(view);
  expect(view.state.doc.toString()).toBe(source);
});

it("AC-C-28: カーソル位置の表だけを桁揃え整形し、他の表は触らず 1 回で Undo できる", () => {
  const first = "項目 | 数\n:--|--:\nりんご | 12";
  const second = "x | y\n-|-\n1 | 2";
  setup(`${first}\n\n${second}`);
  const rowPos = view.state.doc.line(3).from + 2;
  view.dispatch({ selection: { anchor: rowPos } });

  expect(canFormatTableAt(view, rowPos)).toBe(true);
  expect(formatTableAt(view)).toBe(true);
  expect(view.state.doc.toString()).toBe(
    `| 項目   |  数 |\n| :----- | --: |\n| りんご |  12 |\n\n${second}`,
  );
  // カーソルは同じ 3 行目の範囲内に留まる。
  expect(view.state.doc.lineAt(view.state.selection.main.head).number).toBe(3);

  // すでに揃っていれば変更せず false を返す（不要な dirty を作らない）。
  const alignedDoc = view.state.doc;
  expect(formatTableAt(view)).toBe(false);
  expect(view.state.doc).toBe(alignedDoc);

  // 1 回の Undo で元の原文へ戻る。
  expect(undo(view)).toBe(true);
  expect(view.state.doc.toString()).toBe(`${first}\n\n${second}`);
  expect(redo(view)).toBe(true);
  expect(view.state.doc.toString()).toContain("| 項目   |  数 |");
});

it("AC-C-28: 表の外・コードブロック内・読み取り専用では整形しない", () => {
  const doc = `本文\n\n\`\`\`\n${source}\n\`\`\``;
  setup(doc);
  expect(canFormatTableAt(view, 0)).toBe(false);
  expect(formatTableAt(view, 0)).toBe(false);
  expect(canFormatTableAt(view, doc.indexOf("A | B"))).toBe(false);
  expect(formatTableAt(view, doc.indexOf("A | B"))).toBe(false);
  view.destroy();

  view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc: source,
      extensions: [markdown({ base: markdownLanguage }), EditorState.readOnly.of(true)],
    }),
  });
  expect(canFormatTableAt(view, 0)).toBe(false);
  expect(formatTableAt(view, 0)).toBe(false);
  expect(view.state.doc.toString()).toBe(source);
});

it("AC-C-28: 全角空白で始まる行を整形しても remark-gfm の列構成がずれない", () => {
  const doc = "a|b\n-|-\n　|2";
  setup(doc);
  expect(formatTableAt(view, 0)).toBe(true);
  expect(renderMarkdown(view.state.doc.toString()).html).toBe(renderMarkdown(doc).html);
});

it("AC-C-28: 余分なセルを含む表は候補にも実行対象にもせず原文を保つ", () => {
  const doc = "a|b\n-|-\nx|y|extra";
  setup(doc);
  expect(canFormatTableAt(view, 0)).toBe(false);
  expect(formatTableAt(view, 0)).toBe(false);
  expect(view.state.doc.toString()).toBe(doc);
});

it("AC-C-28: compositionstart 直後（compositionStarted のみ true）から確定まで候補に出さず本文を変えない", () => {
  setup(source);
  const actions = { editorView: () => view } as AppCommandActions;
  expect(canFormatTableAt(view, 0)).toBe(true);
  expect(appCommands(actions).map((c) => c.label)).toContain("表を整形");

  // compositionstart 直後は compositionStarted === true, composing === false になり得る。
  view.contentDOM.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
  expect(view.compositionStarted).toBe(true);
  expect(view.composing).toBe(false);
  expect(canFormatTableAt(view, 0)).toBe(false);
  expect(appCommands(actions).map((c) => c.label)).not.toContain("表を整形");
  expect(formatTableAt(view, 0)).toBe(false);
  expect(view.state.doc.toString()).toBe(source);

  view.contentDOM.dispatchEvent(
    new CompositionEvent("compositionupdate", { bubbles: true, data: "あ" }),
  );
  expect(canFormatTableAt(view, 0)).toBe(false);
  expect(formatTableAt(view, 0)).toBe(false);
  expect(view.state.doc.toString()).toBe(source);

  view.contentDOM.dispatchEvent(
    new CompositionEvent("compositionend", { bubbles: true, data: "あ" }),
  );
  expect(view.state.doc.toString()).toBe(source);
});

it("AC-C-28: 出力長が上限を超える表は候補にも実行対象にもせず原文を保つ", () => {
  const doc = [
    "| a |",
    "| - |",
    `| ${"x".repeat(1000)} |`,
    ...Array.from({ length: 998 }, () => "| 1 |"),
  ].join("\n");
  setup(doc);
  expect(tableAt(view.state, 0)).toBeDefined();
  expect(canFormatTableAt(view, 0)).toBe(false);
  expect(formatTableAt(view, 0)).toBe(false);
  expect(view.state.doc.toString()).toBe(doc);
});

it("AC-C-28: 表直後の 4 空白・タブのインデントコードを表に取り込まず、表外の原文と描画を保つ", () => {
  for (const codeLine of ["    x|y", "\tx|y"]) {
    const doc = `a|b\n-|-\n${codeLine}`;
    const codePos = doc.indexOf(codeLine) + 1;
    const beforeHtml = renderMarkdown(doc).html;
    expect(beforeHtml).toContain("<pre><code>x|y");

    setup(doc);
    const actions = { editorView: () => view } as AppCommandActions;

    // 表外のインデントコード上では候補にも実行対象にもしない。
    view.dispatch({ selection: { anchor: codePos } });
    expect(canFormatTableAt(view, codePos)).toBe(false);
    expect(appCommands(actions).map((c) => c.label)).not.toContain("表を整形");
    expect(formatTableAt(view, codePos)).toBe(false);
    expect(view.state.doc.toString()).toBe(doc);

    // 表の見出し側から実行しても、表の範囲だけを整形しコード行と描画結果を保つ。
    view.dispatch({ selection: { anchor: 0 } });
    expect(canFormatTableAt(view, 0)).toBe(true);
    expect(formatTableAt(view, 0)).toBe(true);
    expect(view.state.doc.toString()).toBe(`| a   | b   |\n| --- | --- |\n${codeLine}`);
    expect(renderMarkdown(view.state.doc.toString()).html).toBe(beforeHtml);
    view.destroy();
  }
});

it("AC-C-28: 表直後の脚注定義を表に取り込まず、本文の脚注リンクと描画を保つ", () => {
  const doc = "a|b\n-|-\n[^1]: footnote\n\ntext[^1]";
  const footnotePos = doc.indexOf("[^1]:") + 2;
  const beforeHtml = renderMarkdown(doc).html;
  expect(beforeHtml).toContain("footnote");
  expect(beforeHtml).toContain("data-footnote-ref");

  setup(doc);
  const actions = { editorView: () => view } as AppCommandActions;

  // 脚注定義行では候補にも実行対象にもしない。
  view.dispatch({ selection: { anchor: footnotePos } });
  expect(canFormatTableAt(view, footnotePos)).toBe(false);
  expect(appCommands(actions).map((c) => c.label)).not.toContain("表を整形");
  expect(formatTableAt(view, footnotePos)).toBe(false);
  expect(view.state.doc.toString()).toBe(doc);

  // 表側から実行しても脚注定義・本文の脚注リンクは原文と描画のまま保つ。
  view.dispatch({ selection: { anchor: 0 } });
  expect(canFormatTableAt(view, 0)).toBe(true);
  expect(formatTableAt(view, 0)).toBe(true);
  expect(view.state.doc.toString()).toBe("| a   | b   |\n| --- | --- |\n[^1]: footnote\n\ntext[^1]");
  expect(renderMarkdown(view.state.doc.toString()).html).toBe(beforeHtml);
});

it("AC-C-28: 区切り行が 4 空白またはタブで字下げされた段落は表として扱わない", () => {
  for (const doc of ["a|b\n    -|-\nx|y", "a|b\n\t-|-\nx|y"]) {
    setup(doc);
    const actions = { editorView: () => view } as AppCommandActions;
    for (const pos of [0, doc.indexOf("-|-"), doc.indexOf("x|y")]) {
      view.dispatch({ selection: { anchor: pos } });
      expect(canFormatTableAt(view, pos)).toBe(false);
      expect(appCommands(actions).map((c) => c.label)).not.toContain("表を整形");
      expect(formatTableAt(view, pos)).toBe(false);
    }
    expect(view.state.doc.toString()).toBe(doc);
    expect(renderMarkdown(doc).html).not.toContain("<table>");
    view.destroy();
  }
});

it(
  "AC-C-28: 連続空白 32,000 字の表でも候補判定と整形後の再判定が二次的に遅くならない",
  () => {
    const spaces = " ".repeat(32_000);
    const doc = `| a |\n| - |\n| x${spaces}y |`;
    view = new EditorView({
      parent: document.body,
      state: EditorState.create({
        doc,
        extensions: [history(), markdown({ base: markdownLanguage })],
      }),
    });

    const t0 = performance.now();
    expect(canFormatTableAt(view, 0)).toBe(true);
    const checkMs = performance.now() - t0;
    expect(checkMs).toBeLessThan(250);

    expect(formatTableAt(view, 0)).toBe(true);
    expect(view.state.doc.toString()).toContain(`| x${spaces}y |`);

    // 整形により埋め草空白が増えた直後の再判定も高速かつ無変更で終わる。
    const t1 = performance.now();
    expect(canFormatTableAt(view, 0)).toBe(true);
    expect(formatTableAt(view, 0)).toBe(false);
    const recheckMs = performance.now() - t1;
    expect(recheckMs).toBeLessThan(250);
  },
  15_000,
);

it(
  "AC-C-28: 上限超の 8,000 行表でも初回・1 文字編集後の候補判定が同期解析でブロックしない",
  () => {
    const doc = "a|b\n-|-\n" + "x|y\n".repeat(8000);
    view = new EditorView({
      parent: document.body,
      state: EditorState.create({
        doc,
        extensions: [history(), markdown({ base: markdownLanguage })],
      }),
    });
    const actions = { editorView: () => view } as AppCommandActions;

    const t0 = performance.now();
    expect(canFormatTableAt(view, 0)).toBe(false);
    expect(appCommands(actions).map((c) => c.label)).not.toContain("表を整形");
    expect(performance.now() - t0).toBeLessThan(150);

    // 先頭 1 文字を編集してキャッシュが効かない状態でも再判定が高速に終わる。
    view.dispatch({ changes: { from: 0, to: 1, insert: "c" } });
    const t1 = performance.now();
    expect(canFormatTableAt(view, 0)).toBe(false);
    expect(appCommands(actions).map((c) => c.label)).not.toContain("表を整形");
    expect(performance.now() - t1).toBeLessThan(150);
  },
  20_000,
);

it(
  "AC-C-28: 同一セクションに 8,000 行表があっても前後の小さい表の初回・1 文字編集後の判定と整形が高速に動く",
  () => {
    const huge = "a|b\n-|-\n" + "x|y\n".repeat(8000);
    const small = "p|q\n-|-\nfoo|bar";

    // 巨大表の前にある小さい表。
    const beforeDoc = `${small}\n\n${huge}`;
    view = new EditorView({
      parent: document.body,
      state: EditorState.create({
        doc: beforeDoc,
        extensions: [history(), markdown({ base: markdownLanguage })],
      }),
    });
    const actions = { editorView: () => view } as AppCommandActions;

    const t0 = performance.now();
    expect(canFormatTableAt(view, 0)).toBe(true);
    expect(appCommands(actions).map((c) => c.label)).toContain("表を整形");
    expect(performance.now() - t0).toBeLessThan(150);

    view.dispatch({ changes: { from: 0, to: 1, insert: "r" } });
    const t1 = performance.now();
    expect(canFormatTableAt(view, 0)).toBe(true);
    expect(formatTableAt(view, 0)).toBe(true);
    expect(performance.now() - t1).toBeLessThan(150);
    const expectedFormatted = "| r   | q   |\n| --- | --- |\n| foo | bar |";
    expect(view.state.doc.sliceString(0, expectedFormatted.length)).toBe(expectedFormatted);
    view.destroy();

    // 巨大表の後ろにある小さい表。
    const afterDoc = `${huge}\n\n${small}`;
    const smallPos = afterDoc.length - small.length;
    view = new EditorView({
      parent: document.body,
      state: EditorState.create({
        doc: afterDoc,
        selection: { anchor: smallPos },
        extensions: [history(), markdown({ base: markdownLanguage })],
      }),
    });

    const t2 = performance.now();
    expect(canFormatTableAt(view, smallPos)).toBe(true);
    expect(appCommands(actions).map((c) => c.label)).toContain("表を整形");
    expect(performance.now() - t2).toBeLessThan(150);

    view.dispatch({ changes: { from: smallPos, to: smallPos + 1, insert: "r" } });
    const t3 = performance.now();
    expect(canFormatTableAt(view, smallPos)).toBe(true);
    expect(formatTableAt(view, smallPos)).toBe(true);
    expect(performance.now() - t3).toBeLessThan(150);
    expect(view.state.doc.sliceString(smallPos)).toBe("| r   | q   |\n| --- | --- |\n| foo | bar |");
  },
  20_000,
);

it(
  "AC-C-28: 上限内の 3,999 行 1 列表でも初回・整形後の候補判定が数百 ms ブロックしない",
  () => {
    const doc = "|a|\n|-|\n" + "|x|\n".repeat(3999);
    view = new EditorView({
      parent: document.body,
      state: EditorState.create({
        doc,
        extensions: [history(), markdown({ base: markdownLanguage })],
      }),
    });

    const t0 = performance.now();
    expect(canFormatTableAt(view, 0)).toBe(true);
    expect(performance.now() - t0).toBeLessThan(150);

    expect(formatTableAt(view, 0)).toBe(true);

    const t1 = performance.now();
    expect(canFormatTableAt(view, 0)).toBe(true);
    expect(formatTableAt(view, 0)).toBe(false);
    expect(performance.now() - t1).toBeLessThan(150);
  },
  20_000,
);

it("AC-C-28: 空行をまたぐ複合構文（見出し後フェンス/HTML・リスト内 Setext・HTML 内フェンス）では候補に出さず原文と描画を保つ", () => {
  const cases = [
    "- item\n# head\n  ```\n\na|b\n-|-\nx|y\n\n```",
    "- x\n# h\n  <!--\n\na|b\n-|-\nx|y\n\n-->",
    "- item\n  -\n\n  a|b\n  -|-\n  x|y",
    "- foo\n  *\n\n  a|b\n  -|-\n  x|y",
    "<div>\n```\n</div>\n\n```\n\na|b\n-|-\nx|y\n\n```",
    "[^1]: footnote\n\n    code\na|b\n-|-\nx|y",
  ];
  for (const doc of cases) {
    const pos = doc.indexOf("a|b");
    const beforeHtml = renderMarkdown(doc).html;
    view = new EditorView({
      parent: document.body,
      state: EditorState.create({
        doc,
        selection: { anchor: pos },
        extensions: [history(), markdown({ base: markdownLanguage })],
      }),
    });
    const actions = { editorView: () => view } as AppCommandActions;

    expect(canFormatTableAt(view, pos), doc).toBe(false);
    expect(appCommands(actions).map((c) => c.label), doc).not.toContain("表を整形");
    expect(formatTableAt(view, pos), doc).toBe(false);
    expect(view.state.doc.toString()).toBe(doc);
    expect(renderMarkdown(view.state.doc.toString()).html).toBe(beforeHtml);
    view.destroy();
  }
});

it(
  "AC-C-28: 先頭列に異なる負数や HTML 風・番号付き行が並んでも初回・1 文字編集後の候補生成が高速に完了する",
  () => {
    const one = "|a|\n|-|\n" + Array.from({ length: 3999 }, (_, i) => `-${i + 1}\n`).join("");
    const two = "a|b\n-|-\n" + Array.from({ length: 8000 }, (_, i) => `-${i + 1}|y\n`).join("");
    const twoWithin = "a|b\n-|-\n" + Array.from({ length: 1999 }, (_, i) => `-${i + 1}|y\n`).join("");
    const htmlTags =
      "|a|\n|-|\n" + Array.from({ length: 3999 }, (_, i) => `<span id="${i + 1}">\n`).join("");
    const htmlInline =
      "|a|\n|-|\n" + Array.from({ length: 3999 }, (_, i) => `<span id="${i + 1}">hi</span>\n`).join("");
    const ordered = "|a|\n|-|\n" + Array.from({ length: 2000 }, (_, i) => `${i + 2}. a\n`).join("");

    const cases: Array<{ name: string; doc: string; expectCandidate: boolean; editFrom: number }> = [
      { name: "one (3999x1 negative)", doc: one, expectCandidate: true, editFrom: 1 },
      { name: "two (8000x2 negative)", doc: two, expectCandidate: false, editFrom: 0 },
      { name: "twoWithin (1999x2 negative)", doc: twoWithin, expectCandidate: true, editFrom: 0 },
      { name: "htmlTags (3999x1 <span id>)", doc: htmlTags, expectCandidate: true, editFrom: 1 },
      { name: "htmlInline (3999x1 <span id>hi</span>)", doc: htmlInline, expectCandidate: true, editFrom: 1 },
      { name: "ordered (2000x1 2. a)", doc: ordered, expectCandidate: true, editFrom: 1 },
    ];

    for (const c of cases) {
      view = new EditorView({
        parent: document.body,
        state: EditorState.create({
          doc: c.doc,
          extensions: [history(), markdown({ base: markdownLanguage })],
        }),
      });
      const actions = { editorView: () => view } as AppCommandActions;

      const t0 = performance.now();
      const labels0 = appCommands(actions).map((cmd) => cmd.label);
      const ms0 = performance.now() - t0;
      expect(labels0.includes("表を整形"), c.name).toBe(c.expectCandidate);
      expect(ms0, `${c.name} first`).toBeLessThan(120);

      view.dispatch({ changes: { from: c.editFrom, to: c.editFrom + 1, insert: "c" } });
      const t1 = performance.now();
      const labels1 = appCommands(actions).map((cmd) => cmd.label);
      const ms1 = performance.now() - t1;
      expect(labels1.includes("表を整形"), `${c.name} edited`).toBe(c.expectCandidate);
      expect(ms1, `${c.name} edited`).toBeLessThan(120);

      view.destroy();
    }
  },
  25_000,
);

it("AC-C-28: 先行する GFM 表の直後に 2. リスト・単独 HTML タグ・脚注・フェンスが続く複合構文では候補に出さず原文と描画を保つ", () => {
  const cases = [
    "p|q\n-|-\n2. hi\n\n   a|b\n   -|-\n   x|y",
    "p|q\n-|-\n<span>\n```\n\n```\n\na|b\n-|-\nx|y\n\n```",
    "p|q\n-|-\n3) hi\n\n   a|b\n   -|-\n   x|y",
    "p|q\n-|-\n<div>\n```\n\n```\n\na|b\n-|-\nx|y\n\n```",
    "p|q\n-|-\n[^1]: note\n\n    code\na|b\n-|-\nx|y",
    "p|q\n-|-\n```\n\na|b\n-|-\nx|y\n\n```",
  ];
  for (const doc of cases) {
    const pos = doc.indexOf("a|b");
    const beforeHtml = renderMarkdown(doc).html;
    view = new EditorView({
      parent: document.body,
      state: EditorState.create({
        doc,
        selection: { anchor: pos },
        extensions: [history(), markdown({ base: markdownLanguage })],
      }),
    });
    const actions = { editorView: () => view } as AppCommandActions;

    expect(canFormatTableAt(view, pos), doc).toBe(false);
    expect(appCommands(actions).map((c) => c.label), doc).not.toContain("表を整形");
    expect(formatTableAt(view, pos), doc).toBe(false);
    expect(view.state.doc.toString()).toBe(doc);
    expect(renderMarkdown(view.state.doc.toString()).html).toBe(beforeHtml);
    view.destroy();
  }
});

it(
  "AC-C-28: 先行に閉じたコメント・フェンスと巨大クラスタがあっても初回・ヘッダー編集後・整形後・先行編集後の小表判定が高速に完了する",
  () => {
    const small = "r|s\n-|-\nf|g";
    const hugeNeg = "a|b\n-|-\n" + Array.from({ length: 8000 }, (_, i) => `-${i + 1}|y\n`).join("");
    const cases: Array<{ name: string; doc: string; prefixEditPos: number }> = [
      { name: "comment + 8000 neg table", doc: `<!-- hi -->\n\n${hugeNeg}\n${small}`, prefixEditPos: 5 },
      { name: "comment + 40000 words", doc: `<!-- hi -->\n\n${"word\n".repeat(40000)}\n${small}`, prefixEditPos: 5 },
      { name: "comment + 8000 list items", doc: `<!-- hi -->\n\n${"- item\n".repeat(8000)}\n${small}`, prefixEditPos: 5 },
      { name: "fence + 8000 x|y", doc: `\`\`\`\ncode\n\`\`\`\n\n${"x|y\n".repeat(8000)}\n${small}`, prefixEditPos: 4 },
      { name: "4000 closed comments", doc: `${"<!-- hi -->\n\n".repeat(4000)}${small}`, prefixEditPos: 5 },
    ];

    for (const c of cases) {
      const pos = c.doc.length - small.length;
      view = new EditorView({
        parent: document.body,
        state: EditorState.create({
          doc: c.doc,
          selection: { anchor: pos },
          extensions: [history(), markdown({ base: markdownLanguage })],
        }),
      });
      const actions = { editorView: () => view } as AppCommandActions;

      // 1) 初回
      const t0 = performance.now();
      expect(appCommands(actions).map((cmd) => cmd.label), `${c.name} first`).toContain("表を整形");
      expect(performance.now() - t0, `${c.name} first`).toBeLessThan(100);

      // 2) 対象ヘッダー 1 文字編集後
      view.dispatch({ changes: { from: pos, to: pos + 1, insert: "c" } });
      const t1 = performance.now();
      expect(appCommands(actions).map((cmd) => cmd.label), `${c.name} header-edited`).toContain(
        "表を整形",
      );
      expect(performance.now() - t1, `${c.name} header-edited`).toBeLessThan(100);

      // 3) 整形後
      expect(formatTableAt(view, pos)).toBe(true);
      const t2 = performance.now();
      expect(appCommands(actions).map((cmd) => cmd.label), `${c.name} post-format`).toContain(
        "表を整形",
      );
      expect(performance.now() - t2, `${c.name} post-format`).toBeLessThan(100);

      // 4) 先行部分（prefix やフェンス内）1 文字編集後
      view.dispatch({ changes: { from: c.prefixEditPos, to: c.prefixEditPos + 1, insert: "z" } });
      const t3 = performance.now();
      expect(appCommands(actions).map((cmd) => cmd.label), `${c.name} prefix-edited`).toContain(
        "表を整形",
      );
      expect(performance.now() - t3, `${c.name} prefix-edited`).toBeLessThan(100);

      view.destroy();
    }
  },
  25_000,
);
