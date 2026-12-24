/** GFM の表だけを編集する。セル内の強調・コード・リンクなどは Markdown のまま保つ。 */
export type Alignment = "left" | "center" | "right" | null;
export interface TableData {
  /** 先頭行はヘッダー。 */
  rows: string[][];
  align: Alignment[];
}
export interface Cell {
  row: number;
  column: number;
}

// 極端に縦長・横長のデータで入力欄の数が膨れ上がらないよう、確保前に判定する。
export const MAX_CELLS = 4000;

function filled<T>(width: number, value: T) {
  return Array<T>(width).fill(value);
}

export function emptyTable(): TableData {
  return { rows: [filled(3, ""), filled(3, ""), filled(3, "")], align: filled(3, null) };
}

/** 両端の罫線は任意。奇数本のバックスラッシュ直後の | はセル内の文字。 */
function cells(line: string) {
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "\\") i++;
    else if (line[i] === "|") {
      const value = line.slice(start, i).trim();
      if (start !== 0 || value) parts.push(value);
      start = i + 1;
    }
  }
  const last = line.slice(start).trim();
  if (last || !parts.length) parts.push(last);
  return parts.map((value) =>
    value.replace(/(\\+)\|/g, (_, slashes: string) => "\\".repeat((slashes.length - 1) / 2) + "|"),
  );
}

export function parseTable(source: string): TableData | null {
  const lines = source.split(/\r?\n/);
  if (lines.length < 2 || lines.length - 1 > MAX_CELLS) return null;
  const separators = cells(lines[1]!);
  if (!separators.every((value) => /^:?-+:?$/.test(value))) return null;
  const rows = lines.filter((_, i) => i !== 1).map(cells);
  const width = rows.reduce((n, row) => Math.max(n, row.length), separators.length);
  if (rows.length * width > MAX_CELLS) return null;
  const align = separators.map<Alignment>((value) =>
    value.startsWith(":")
      ? value.endsWith(":")
        ? "center"
        : "left"
      : value.endsWith(":")
        ? "right"
        : null,
  );
  while (align.length < width) align.push(null);
  for (const row of rows) while (row.length < width) row.push("");
  return { rows, align };
}

export function escapeTableCell(value: string): string {
  return value
    .trim()
    .replace(/(\\*)\|/g, (_, slashes: string) => "\\".repeat(slashes.length * 2 + 1) + "|");
}

export function formatTable({ rows, align }: TableData) {
  function line(values: string[]) {
    return "| " + values.join(" | ") + " |";
  }
  const result = rows.map((row) => line(row.map(escapeTableCell)));
  const marks = { left: ":---", center: ":---:", right: "---:" };
  result.splice(1, 0, line(align.map((value) => (value ? marks[value] : "---"))));
  return result.join("\n");
}

/** 行・列は選択位置の次に挿入。ヘッダーと最後の列は消さない。 */
export function resizeTable(
  data: TableData,
  cell: Cell,
  axis: "row" | "column",
  add: boolean,
): TableData {
  const { row, column } = cell;
  const height = data.rows.length;
  const width = data.align.length;
  if (add && height * width + (axis === "row" ? width : height) > MAX_CELLS) return data;
  if (axis === "row") {
    if (!add && row === 0) return data;
    const rows = data.rows.slice();
    if (add) rows.splice(row + 1, 0, filled(width, ""));
    else rows.splice(row, 1);
    return { ...data, rows };
  }
  if (!add && width === 1) return data;
  function change<T>(items: T[], value: T) {
    const next = items.slice();
    if (add) next.splice(column + 1, 0, value);
    else next.splice(column, 1);
    return next;
  }
  return { align: change(data.align, null), rows: data.rows.map((values) => change(values, "")) };
}

/** 表計算ソフトからのタブ区切り貼り付け。足りない部分だけ行・列を増やす。 */
export function pasteCells(data: TableData, start: Cell, text: string): TableData | null {
  const pasted = text
    .replace(/\r\n?/g, "\n")
    .replace(/\n$/, "")
    .split("\n")
    .map((line) => line.split("\t"));
  const height = Math.max(data.rows.length, start.row + pasted.length);
  const width = pasted.reduce((w, row) => Math.max(w, start.column + row.length), data.align.length);
  if (height * width > MAX_CELLS) return null;
  const align = data.align.concat(filled(width - data.align.length, null));
  const rows = Array.from({ length: height }, (_, r) =>
    Array.from(
      { length: width },
      (_, c) => pasted[r - start.row]?.[c - start.column] ?? data.rows[r]?.[c] ?? "",
    ),
  );
  return { align, rows };
}

/** 本文の途中を切断せず、現在行の下または空行に挿入。表と本文を空行で隔てる。 */
export function insertTable(doc: string, pos: number, source: string) {
  const start = pos === 0 ? 0 : doc.lastIndexOf("\n", pos - 1) + 1;
  const end = doc.indexOf("\n", pos);
  const to = end < 0 ? doc.length : end;
  const from = doc.slice(start, to).trim() ? to : start;
  const before = doc.slice(0, from);
  const after = doc.slice(to);
  const prefix = !before || before.endsWith("\n\n") ? "" : before.endsWith("\n") ? "\n" : "\n\n";
  const suffix = after.startsWith("\n\n") ? "" : after.startsWith("\n") ? "\n" : "\n\n";
  const insert = prefix + source + suffix;
  return { from, to, insert, anchor: from + prefix.length + source.length + 1 };
}
