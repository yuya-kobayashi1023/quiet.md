import { describe, expect, it } from "vitest";
import { renderMarkdown } from "./markdown";
import { emptyTable, formatTable, insertTable, parseTable, pasteCells, resizeTable } from "./table";

describe("テーブルの GUI 編集", () => {
  it("先頭が空行のノートの先頭にも挿入できる", () => {
    expect(insertTable("\n本文", 0, "表")).toEqual({ from: 0, to: 0, insert: "表\n", anchor: 2 });
    expect(insertTable("", 0, "表")).toEqual({ from: 0, to: 0, insert: "表\n\n", anchor: 2 });
  });
  it("既存の段落を分断せず表の前後を空ける", () => {
    const text = "前の段落\n次の段落";
    const { from, to, insert } = insertTable(text, 1, "表");
    expect(text.slice(0, from) + insert + text.slice(to)).toBe("前の段落\n\n表\n\n次の段落");
  });
  it("インライン記法・内部のパイプ・空欄・列の配置を保持する", () => {
    const source = "品名 | 数 | 備考\n:--|:-:|--:\n**朝** | | A\\|B\n[昼](x.md) | 5";
    const data = parseTable(source)!;
    expect(data.rows).toEqual([
      ["品名", "数", "備考"],
      ["**朝**", "", "A|B"],
      ["[昼](x.md)", "5", ""],
    ]);
    expect(data.align).toEqual(["left", "center", "right"]);
    expect(parseTable(formatTable(data))).toEqual(data);
    expect(renderMarkdown(formatTable(data)).html).toContain("A|B");
  });
  it("短い行を補い、ヘッダーより長い行のセルも消さない", () => {
    const table = parseTable("| a | b |\n| --- | --- |\n| x | y | z |")!;
    expect(table.rows).toEqual([
      ["a", "b", ""],
      ["x", "y", "z"],
    ]);
    expect(table.align).toEqual([null, null, null]);
  });
  it("列・行の挿入と削除はアラインメントと一緒に動かす", () => {
    const data = parseTable("x | y\n- | :-:\na | b")!;
    const cell = { row: 0, column: 0 };
    const more = resizeTable(data, cell, "column", true);
    expect(more.align).toEqual([null, null, "center"]);
    expect(more.rows[1]).toEqual(["a", "", "b"]);
    expect(resizeTable(more, { ...cell, column: 1 }, "column", false)).toEqual(data);
    expect(resizeTable(data, cell, "row", false)).toBe(data);
    expect(resizeTable(data, cell, "row", true).rows[1]).toEqual(["", ""]);
  });
  it("複数セルの貼り付けは必要な範囲を広げて反映する", () => {
    const data = pasteCells(emptyTable(), { row: 2, column: 2 }, "A\tB\r\nC\tD\r\n")!;
    expect(data.rows.slice(-2)).toEqual([
      ["", "", "A", "B"],
      ["", "", "C", "D"],
    ]);
    expect(data.align).toHaveLength(4);
    expect(pasteCells(data, { row: 0, column: 0 }, "\t".repeat(5000))).toBeNull();
  });
});
