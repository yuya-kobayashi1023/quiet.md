import { describe, expect, it } from "vitest";
import { parseGfmAst } from "./headings";
import { renderMarkdown } from "./markdown";
import { parseTable } from "./table";
import {
  canFormatTableSource,
  displayWidth,
  findTopLevelGfmTableRange,
  formatAlignedTable,
  formatTableSource,
} from "./table-format";

describe("AC-C-28: GFM 表の桁揃え整形（IDEA-019）", () => {
  it("半角・全角・半角カナ・結合文字の表示幅を数えられる", () => {
    expect(displayWidth("abc")).toBe(3);
    expect(displayWidth("日本語")).toBe(6);
    expect(displayWidth("Aあ1")).toBe(4);
    expect(displayWidth("ｱｲｳ")).toBe(3);
    expect(displayWidth("が")).toBe(2);
    // NFD 分解された「か」+ 結合濁点（U+3099）は 2 桁として数える。
    expect(displayWidth("か\u3099")).toBe(2);
    expect(displayWidth("　")).toBe(2);
    // 補助面の仮名（U+1B001）は全角 2 桁、キリル結合記号（U+0483）は 0 桁。
    expect(displayWidth("\u{1B001}")).toBe(2);
    expect(displayWidth("а\u0483")).toBe(1);
  });

  it("全角と半角が混ざる表を各列の最大表示幅と配置に合わせて揃える", () => {
    const source = [
      "項目 | 個数 | 備考",
      ":--|---:|:--:",
      "りんご | 12 | 甘い",
      "A | 3 | ok",
    ].join("\n");

    const formatted = formatTableSource(source)!;
    const lines = formatted.split("\n");
    expect(lines).toEqual([
      "| 項目   | 個数 | 備考 |",
      "| :----- | ---: | :--: |",
      "| りんご |   12 | 甘い |",
      "| A      |    3 |  ok  |",
    ]);
    // すべての行で表示幅が一致する。
    const expectedWidth = displayWidth(lines[0]!);
    for (const line of lines) {
      expect(displayWidth(line)).toBe(expectedWidth);
    }
    // 2 回目以降の整形は結果が変わらない（べき等）。
    expect(formatTableSource(formatted)).toBe(formatted);
  });

  it("インライン記法・エスケープパイプ・空セル・短い行を保ったまま整形する", () => {
    const source = "品名 | 数 | 備考\n-|:-:|-:\n**朝** | | A\\|B\n[昼](x.md) | 5";
    const formatted = formatTableSource(source)!;
    expect(parseTable(formatted)).toEqual(parseTable(source));
    expect(renderMarkdown(formatted).html).toContain("A|B");
    expect(formatted.split("\n")[1]).toMatch(/^\| -+ \| :-+: \| -+: \|$/);
  });

  it("ヘッダーと区切りだけの 2 行表も最小幅 3 で崩さず整形する", () => {
    const formatted = formatTableSource("a | b | c | d\n- | :- | -: | :-:")!;
    expect(formatted).toBe(
      [
        "| a   | b   |   c |  d  |",
        "| --- | :-- | --: | :-: |",
      ].join("\n"),
    );
    expect(parseTable(formatted)).toEqual({
      rows: [["a", "b", "c", "d"]],
      align: [null, "left", "right", "center"],
    });
  });

  it("表でない文字列や上限を超える表は null を返し変更しない", () => {
    expect(formatTableSource("ただの段落")).toBeNull();
    expect(formatTableSource("| a | b |\n| not-a-sep | --- |")).toBeNull();
    const tooLarge = ["| a |", "| --- |", ...Array.from({ length: 4005 }, () => "| x |")].join("\n");
    expect(formatTableSource(tooLarge)).toBeNull();
    expect(formatAlignedTable({ rows: [], align: [] })).toBe("");
  });

  it("AC-C-28: 全角空白や NBSP を含むセルを消さず、列ずれを起こさない", () => {
    const source = "a|b\n-|-\n　|2\n\u00A0|3";
    const beforeCells = renderMarkdown(source)
      .html.match(/<td>[\s\S]*?<\/td>/g);
    const formatted = formatTableSource(source)!;
    const afterCells = renderMarkdown(formatted)
      .html.match(/<td>[\s\S]*?<\/td>/g);

    expect(beforeCells).toEqual(["<td>　</td>", "<td>2</td>", "<td>\u00A0</td>", "<td>3</td>"]);
    expect(afterCells).toEqual(beforeCells);
    expect(formatted).toBe(
      [
        "| a   | b   |",
        "| --- | --- |",
        "| 　  | 2   |",
        "| \u00A0   | 3   |",
      ].join("\n"),
    );
    expect(formatTableSource(formatted)).toBe(formatted);
  });

  it("AC-C-28: 見出し・区切りより列数が多い行を含む表は列を新設せず対象外にする", () => {
    // 余分なセルがある行を含む表は対象外（列を増やさない・原文も削らない）。
    expect(formatTableSource("a|b\n-|-\nx|y|extra")).toBeNull();
    // 見出しと区切りの列数が食い違う表も対象外。
    expect(formatTableSource("a|b|c\n-|-\nx|y|z")).toBeNull();
    expect(formatTableSource("a|b\n-|-|-\nx|y")).toBeNull();

    // 一方で短い行の補完は GFM の描画列数を変えないため整形できる。
    const shortRow = "a|b\n-|-\nx";
    const formatted = formatTableSource(shortRow)!;
    expect(formatted).toBe("| a   | b   |\n| --- | --- |\n| x   |     |");
    expect(renderMarkdown(formatted).html.match(/<th>/g)).toHaveLength(2);
    expect(renderMarkdown(formatted).html.match(/<td>/g)).toHaveLength(2);
  });

  it("AC-C-28: セル数上限内でも出力長が過大になる表は空白を生成せず対象外にする", () => {
    // 1 列・1,000 行で 1 セルだけ 1,000 字（入力約 7 KB → 展開すると約 100 万字）。
    const bloated = [
      "| a |",
      "| - |",
      `| ${"x".repeat(1000)} |`,
      ...Array.from({ length: 998 }, () => "| 1 |"),
    ].join("\n");
    expect(canFormatTableSource(bloated)).toBe(false);
    expect(formatTableSource(bloated)).toBeNull();

    // 1 列・見出し込み 4,000 行で 1 セルだけ 14 万字（展開すると V8 文字列上限超の約 5.6 億字）。
    const extreme = [
      "| a |",
      "| - |",
      `| ${"x".repeat(140_000)} |`,
      ...Array.from({ length: 3998 }, () => "| 1 |"),
    ].join("\n");
    expect(canFormatTableSource(extreme)).toBe(false);
    expect(formatTableSource(extreme)).toBeNull();
  });

  it("AC-C-28: 長い連続空白を含むセルでも線形時間で判定・整形でき、内部空白を保ったまま再判定できる", () => {
    const spaces = " ".repeat(32_000);
    const source = `| a |\n| - |\n| x${spaces}y |`;

    const t0 = performance.now();
    expect(canFormatTableSource(source)).toBe(true);
    const checkMs = performance.now() - t0;
    expect(checkMs).toBeLessThan(200);

    const t1 = performance.now();
    const formatted = formatTableSource(source);
    const formatMs = performance.now() - t1;
    expect(formatMs).toBeLessThan(200);
    expect(formatted).not.toBeNull();
    expect(formatted).toContain(`| x${spaces}y |`);

    // 整形後の埋め草空白が大量に含まれる状態でも再判定が線形時間で終わる。
    const t2 = performance.now();
    expect(canFormatTableSource(formatted!)).toBe(true);
    expect(formatTableSource(formatted!)).toBe(formatted);
    const recheckMs = performance.now() - t2;
    expect(recheckMs).toBeLessThan(200);
  });

  it("AC-C-28: トップレベル GFM 表の正確な境界だけを返し、表外のコード・脚注・入れ子表を巻き込まない", () => {
    const withCode = "a|b\n-|-\n    x|y";
    expect(findTopLevelGfmTableRange(withCode, 0)).toEqual({ from: 0, to: 7 });
    expect(findTopLevelGfmTableRange(withCode, 8)).toBeUndefined();

    const withIndentedHeader = "  a|b\n  -|-\n    x|y";
    expect(findTopLevelGfmTableRange(withIndentedHeader, 0)).toEqual({ from: 0, to: 11 });
    expect(findTopLevelGfmTableRange(withIndentedHeader, 12)).toBeUndefined();

    const withFootnote = "a|b\n-|-\n[^1]: footnote\n\ntext[^1]";
    expect(findTopLevelGfmTableRange(withFootnote, 0)).toEqual({ from: 0, to: 7 });
    expect(findTopLevelGfmTableRange(withFootnote, 10)).toBeUndefined();

    expect(findTopLevelGfmTableRange("a|b\n    -|-\nx|y", 0)).toBeUndefined();
    expect(findTopLevelGfmTableRange("> a|b\n> -|-\n> x|y", 2)).toBeUndefined();
    expect(findTopLevelGfmTableRange("- a|b\n  -|-\n  x|y", 2)).toBeUndefined();
    expect(findTopLevelGfmTableRange("<!--\na|b\n-|-\nx|y\n-->", 6)).toBeUndefined();
  });

  it("AC-C-28: 同一セクション内に 8,000 行の巨大表があっても前後の小さい表・上限超表・3,999 行 1 列表を高速に判定できる", () => {
    const hugeTable = "a|b\n-|-\n" + "x|y\n".repeat(8000);
    const smallTable = "p|q\n-|-\nfoo|bar";

    // 上限超の 8,000 行表自体（初回・1 文字編集後）。
    const t0 = performance.now();
    expect(findTopLevelGfmTableRange(hugeTable, 0)).toBeUndefined();
    expect(performance.now() - t0).toBeLessThan(150);

    const editedHuge = "c" + hugeTable.slice(1);
    const t1 = performance.now();
    expect(findTopLevelGfmTableRange(editedHuge, 0)).toBeUndefined();
    expect(performance.now() - t1).toBeLessThan(150);

    // 同じセクション内で 8,000 行表の前にある小さい表。
    const beforeHuge = `${smallTable}\n\n${hugeTable}`;
    const t2 = performance.now();
    expect(findTopLevelGfmTableRange(beforeHuge, 0)).toEqual({ from: 0, to: smallTable.length });
    expect(performance.now() - t2).toBeLessThan(150);

    // 同じセクション内で 8,000 行表の後ろにある小さい表。
    const afterHuge = `${hugeTable}\n\n${smallTable}`;
    const afterOffset = afterHuge.length - smallTable.length;
    const t3 = performance.now();
    expect(findTopLevelGfmTableRange(afterHuge, afterOffset)).toEqual({
      from: afterOffset,
      to: afterHuge.length,
    });
    expect(performance.now() - t3).toBeLessThan(150);

    // 上限内の 3,999 行 1 列表。
    const tallOneCol = "|a|\n|-|\n" + "|x|\n".repeat(3999);
    const t4 = performance.now();
    const tallRange = findTopLevelGfmTableRange(tallOneCol, 0);
    expect(tallRange).toEqual({ from: 0, to: tallOneCol.length - 1 });
    expect(canFormatTableSource(tallOneCol.slice(tallRange!.from, tallRange!.to))).toBe(true);
    expect(performance.now() - t4).toBeLessThan(150);
  });

  it("AC-C-28: 空行前の複合ブロック（見出しで閉じたリスト後のフェンス/HTML・リスト内 Setext・HTML 内フェンス）で誤認しない", () => {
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
      expect(findTopLevelGfmTableRange(doc, pos), doc).toBeUndefined();
    }
  });

  it("AC-C-28: 先頭列に異なる負数や HTML 風・番号付き行が多数並んでも行ごとの同期解析で遅延しない", () => {
    const one = "|a|\n|-|\n" + Array.from({ length: 3999 }, (_, i) => `-${i + 1}\n`).join("");
    const t0 = performance.now();
    const oneRange = findTopLevelGfmTableRange(one, 0);
    expect(oneRange).toEqual({ from: 0, to: one.length - 1 });
    expect(canFormatTableSource(one.slice(oneRange!.from, oneRange!.to))).toBe(true);
    expect(performance.now() - t0).toBeLessThan(100);

    const two = "a|b\n-|-\n" + Array.from({ length: 8000 }, (_, i) => `-${i + 1}|y\n`).join("");
    const t1 = performance.now();
    expect(findTopLevelGfmTableRange(two, 0)).toBeUndefined();
    expect(performance.now() - t1).toBeLessThan(100);

    const twoWithin = "a|b\n-|-\n" + Array.from({ length: 1999 }, (_, i) => `-${i + 1}|y\n`).join("");
    const t2 = performance.now();
    const twoRange = findTopLevelGfmTableRange(twoWithin, 0);
    expect(twoRange).toEqual({ from: 0, to: twoWithin.length - 1 });
    expect(canFormatTableSource(twoWithin.slice(twoRange!.from, twoRange!.to))).toBe(true);
    expect(performance.now() - t2).toBeLessThan(100);

    const htmlBlockRows =
      "|a|\n|-|\n" + Array.from({ length: 3999 }, (_, i) => `<span id="${i + 1}">\n`).join("");
    const t3 = performance.now();
    expect(findTopLevelGfmTableRange(htmlBlockRows, 0)).toEqual({ from: 0, to: 7 });
    expect(performance.now() - t3).toBeLessThan(100);

    const htmlInlineRows =
      "|a|\n|-|\n" + Array.from({ length: 3999 }, (_, i) => `<span id="${i + 1}">hi</span>\n`).join("");
    const t4 = performance.now();
    const inlineRange = findTopLevelGfmTableRange(htmlInlineRows, 0);
    expect(inlineRange).toEqual({ from: 0, to: htmlInlineRows.length - 1 });
    expect(performance.now() - t4).toBeLessThan(100);

    const orderedRows =
      "|a|\n|-|\n" + Array.from({ length: 2000 }, (_, i) => `${i + 2}. a\n`).join("");
    const t5 = performance.now();
    expect(findTopLevelGfmTableRange(orderedRows, 0)).toEqual({ from: 0, to: 7 });
    expect(performance.now() - t5).toBeLessThan(100);
  });

  it("AC-C-28: 空行前の複合構文を含むランダム生成文書で全文書 parseGfmAst のトップレベル table と完全一致する", () => {
    const oracleRange = (doc: string, pos: number) => {
      const tree = parseGfmAst(doc);
      for (const node of tree.children) {
        if (node.type !== "table") continue;
        const rawStart = node.position?.start.offset;
        const rawEnd = node.position?.end.offset;
        if (rawStart == null || rawEnd == null) continue;
        const lineStart = rawStart === 0 ? 0 : doc.lastIndexOf("\n", rawStart - 1) + 1;
        const nl = doc.indexOf("\n", rawEnd);
        const lineEnd = nl === -1 ? doc.length : nl;
        const contentEnd =
          lineEnd > rawEnd && doc.charCodeAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd;
        if (pos >= lineStart && pos <= contentEnd) return { from: lineStart, to: contentEnd };
      }
      return undefined;
    };

    let seed = 0x135_2026;
    const rand = () => {
      seed |= 0;
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(rand() * arr.length)]!;

    const blocks = [
      "- item\n# head\n  ```",
      "- x\n# h\n  <!--",
      "- item\n  -",
      "- foo\n  *",
      "- item\n  =",
      "<div>\n```\n</div>\n\n```",
      "[^1]: footnote",
      "1. item",
      "<!-- ok -->",
      "<pre>",
      "</pre>",
      "> ```",
      "    code",
      "~~~",
      "para",
      "p|q\n-|-\n1|2",
      "p|q\n-|-\n2. hi",
      "p|q\n-|-\n3) hi",
      "p|q\n-|-\n<span>\n```",
      "p|q\n-|-\n<div>\n```",
      "p|q\n-|-\n[^1]: note",
    ] as const;
    const seps = ["\n", "\n\n"] as const;
    const tables = [
      "a|b\n-|-\nx|y",
      "  a|b\n  -|-\n  x|y",
      "    a|b\n    -|-\n    x|y",
      "    code\na|b\n-|-\nx|y",
      "a\n:-\nb",
    ] as const;
    const suffixes = [
      "",
      "\n-1|y",
      "\n---",
      "\n    x|y",
      "\n[^1]: note",
      "\n<span id=\"1\">",
      "\n<span id=\"1\">hi</span>",
      "\n2. a",
    ] as const;

    for (let i = 0; i < 200; i++) {
      const count = 1 + Math.floor(rand() * 3);
      let doc = "";
      for (let j = 0; j < count; j++) {
        doc += pick(blocks) + pick(seps);
      }
      const tblStart = doc.length;
      const tbl = pick(tables);
      doc += tbl + pick(suffixes);
      if (rand() < 0.4) doc += "\n\n```";
      if (rand() < 0.3) doc += "\n\n-->";

      for (const pos of [
        tblStart,
        Math.min(doc.length, tblStart + 2),
        Math.min(doc.length, tblStart + tbl.length - 1),
        Math.min(doc.length, tblStart + tbl.length + 2),
      ]) {
        expect(findTopLevelGfmTableRange(doc, pos), `case ${i} pos=${pos}\n${doc}`).toEqual(
          oracleRange(doc, pos),
        );
      }
    }
  });

  it("AC-C-28: 先行する GFM 表の直後に 2. リスト・単独 HTML タグ・脚注・フェンスが続く複合構文でも誤認しない", () => {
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
      expect(findTopLevelGfmTableRange(doc, pos), doc).toBeUndefined();
    }
  });

  it("AC-C-28: 先行に閉じたコメントやフェンス＋巨大クラスタがあっても初回・先行編集後の小表判定が遅延しない", () => {
    const small = "r|s\n-|-\nf|g";
    const hugeNeg = "a|b\n-|-\n" + Array.from({ length: 8000 }, (_, i) => `-${i + 1}|y\n`).join("");
    const cases: Array<{ name: string; doc: string; editIndex: number }> = [
      { name: "comment + 8000 neg table", doc: `<!-- hi -->\n\n${hugeNeg}\n${small}`, editIndex: 5 },
      { name: "comment + 40000 words", doc: `<!-- hi -->\n\n${"word\n".repeat(40000)}\n${small}`, editIndex: 5 },
      { name: "comment + 8000 list items", doc: `<!-- hi -->\n\n${"- item\n".repeat(8000)}\n${small}`, editIndex: 5 },
      { name: "fence + 8000 x|y", doc: `\`\`\`\ncode\n\`\`\`\n\n${"x|y\n".repeat(8000)}\n${small}`, editIndex: 4 },
      { name: "4000 closed comments", doc: `${"<!-- hi -->\n\n".repeat(4000)}${small}`, editIndex: 5 },
    ];
    for (const c of cases) {
      const pos = c.doc.length - small.length;
      const t0 = performance.now();
      expect(findTopLevelGfmTableRange(c.doc, pos), `${c.name} first`).toEqual({
        from: pos,
        to: c.doc.length,
      });
      expect(performance.now() - t0, `${c.name} first`).toBeLessThan(100);

      const edited = c.doc.slice(0, c.editIndex) + "z" + c.doc.slice(c.editIndex + 1);
      const t1 = performance.now();
      expect(findTopLevelGfmTableRange(edited, pos), `${c.name} prefix-edited`).toEqual({
        from: pos,
        to: edited.length,
      });
      expect(performance.now() - t1, `${c.name} prefix-edited`).toBeLessThan(100);
    }
  });
});
