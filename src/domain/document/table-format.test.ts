import { describe, expect, it } from "vitest";
import { renderMarkdown } from "./markdown";
import { parseTable } from "./table";
import { displayWidth, formatAlignedTable, formatTableSource } from "./table-format";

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
});
