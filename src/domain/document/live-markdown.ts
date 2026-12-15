import type { SyntaxNode, Tree } from "@lezer/common";

export interface Span {
  from: number;
  to: number;
}

interface Lines {
  lineAt(pos: number): Span;
}

const editingUnits = new Set([
  "Paragraph",
  "Task",
  "FencedCode",
  "CodeBlock",
  "Table",
  "SetextHeading1",
  "SetextHeading2",
]);

/** 選択と重なる段落は改行を含めて開く。リスト全体や引用全体には広げない。 */
export function editingRanges(tree: Tree, doc: Lines, selections: readonly Span[]): Span[] {
  function unit(pos: number) {
    const line = doc.lineAt(pos);
    let result = line;
    for (
      let node: SyntaxNode | null = tree.resolve(pos, pos === line.from ? 1 : -1);
      node;
      node = node.parent
    ) {
      if (editingUnits.has(node.name)) result = node;
    }
    return result;
  }
  return selections.map(({ from, to }) => ({
    from: doc.lineAt(unit(from).from).from,
    to: doc.lineAt(unit(to).to).to,
  }));
}

/** 表の区切り行を飛ばし、クリックしたセルのソース位置へ。エスケープ済みの | は分割しない。 */
export function tableCellOffset(source: string, row: number, column: number): number {
  const lines = source.split("\n");
  const index = row === 0 ? 0 : row + 1;
  const line = lines[index];
  if (line == null) return 0;
  let start = /^\s*\|/.exec(line)?.[0].length ?? 0;
  for (let i = start; column > 0 && i < line.length; i++) {
    if (line[i] === "\\") i++;
    else if (line[i] === "|") {
      start = i + 1;
      column--;
    }
  }
  return (
    lines.slice(0, index).reduce((offset, value) => offset + value.length + 1, 0) +
    start +
    (line.slice(start).match(/^\s*/)?.[0].length ?? 0)
  );
}
