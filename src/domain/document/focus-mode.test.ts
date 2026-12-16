import { markdownLanguage } from "@codemirror/lang-markdown";
import { Text } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { dimmedLineStarts } from "./focus-mode";

function dimmed(source: string, cursors: string[]) {
  const doc = Text.of(source.split("\n"));
  const tree = markdownLanguage.parser.parse(source);
  const selections = cursors.map((t) => {
    const at = source.indexOf(t);
    if (at < 0) throw new Error(t);
    return { from: at, to: at };
  });
  const starts = dimmedLineStarts(tree, doc, selections, { from: 0, to: doc.length });
  return starts.map((from) => doc.lineAt(from).text);
}

const SOURCE = [
  "# 見出し",
  "",
  "一つ目の段落の",
  "続きの行",
  "",
  "- 項目A",
  "- 項目B",
  "",
  "```js",
  "const a = 1;",
  "```",
].join("\n");

describe("フォーカスモードで薄める行（AC-Q-4）", () => {
  it("カーソルのある段落は複数行でもまとめて明るく残し、それ以外を薄める", () => {
    expect(dimmed(SOURCE, ["続きの行"])).toEqual([
      "# 見出し",
      "",
      "",
      "- 項目A",
      "- 項目B",
      "",
      "```js",
      "const a = 1;",
      "```",
    ]);
  });

  it("リストは項目の単位、コードブロックはブロック全体を単位にする", () => {
    expect(dimmed(SOURCE, ["項目B"])).toContain("- 項目A");
    expect(dimmed(SOURCE, ["項目B"])).not.toContain("- 項目B");
    const inCode = dimmed(SOURCE, ["const"]);
    expect(inCode).not.toContain("```js");
    expect(inCode).not.toContain("const a = 1;");
    expect(inCode).toContain("一つ目の段落の");
  });

  it("複数のカーソルがあれば、その全部の単位を明るく残す", () => {
    const result = dimmed(SOURCE, ["見出し", "項目A"]);
    expect(result).not.toContain("# 見出し");
    expect(result).not.toContain("- 項目A");
    expect(result).toContain("続きの行");
  });

  it("選択範囲が段落をまたぐと、間の行も含めて明るく残す（選択範囲は薄めない。AC-Q-6）", () => {
    const doc = Text.of(SOURCE.split("\n"));
    const tree = markdownLanguage.parser.parse(SOURCE);
    const from = SOURCE.indexOf("一つ目");
    const to = SOURCE.indexOf("項目A");
    const starts = dimmedLineStarts(tree, doc, [{ from, to }], { from: 0, to: doc.length });
    for (let pos = from; pos <= to; pos++) {
      expect(starts).not.toContain(doc.lineAt(pos).from);
    }
  });

  it("渡した範囲の行だけを数える", () => {
    const doc = Text.of(SOURCE.split("\n"));
    const tree = markdownLanguage.parser.parse(SOURCE);
    const area = { from: doc.line(6).from, to: doc.line(7).to };
    const at = SOURCE.indexOf("見出し");
    expect(dimmedLineStarts(tree, doc, [{ from: at, to: at }], area)).toEqual([
      doc.line(6).from,
      doc.line(7).from,
    ]);
  });
});
