import { markdownLanguage } from "@codemirror/lang-markdown";
import { Text } from "@codemirror/state";
import { expect, it } from "vitest";
import { editingRanges, tableCellOffset } from "./live-markdown";

it("カーソルの段落だけを開き、リストの他の行と引用には広げない", () => {
  const source = "## 見出し\n\n**強調**\n続き\n\n- [ ] 予定\n- [x] 完了\n\n> 引用";
  const doc = Text.of(source.split("\n"));
  const tree = markdownLanguage.parser.parse(source);
  const selected = ["続き", "予定", "引用"].map((t) => source.indexOf(t));
  const ranges = editingRanges(
    tree,
    doc,
    selected.map((from) => ({ from, to: from })),
  );
  expect(ranges.map((r) => source.slice(r.from, r.to))).toEqual([
    "**強調**\n続き",
    "- [ ] 予定",
    "> 引用",
  ]);
});

it("先頭・末尾のパイプやエスケープがあっても表のセルに対応する", () => {
  for (const row of ["| a\\|b | 値 |", "a\\|b | 値"]) {
    const source = "列 | 列\n--- | ---\n" + row;
    expect(tableCellOffset(source, 1, 1)).toBe(source.indexOf("値"));
  }
});
