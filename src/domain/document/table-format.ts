/**
 * GFM の表を全角・半角の表示幅に合わせて桁揃え整形する純粋ロジック（IDEA-019）。
 *
 * - 既存の最小整形 `formatTable`（ADR-031 のテーブル GUI 編集用）は変えず、
 *   明示実行の「表を整形」と将来の IDEA-011（Tab セル移動）で共有できる桁揃え処理を提供する。
 * - 区切りの空白は GFM に合わせて ASCII の半角空白・タブだけを除き、全角空白（U+3000）や NBSP を保つ。
 * - 見出し・区切りより列数が多い行を含む表は、列の新設やセルの切り捨てを避けるため対象外とする。
 * - 空白の展開前に出力文字数を見積もり、上限（`MAX_FORMATTED_CHARS`）を超える表は対象外とする。
 */

import { MAX_CELLS, type Alignment, type TableData } from "./table";

const MIN_COLUMN_WIDTH = 3;
/** 1 セルだけ極端に長い表を全行へ展開してメモリ・文字列上限を圧迫しないための出力文字数上限。 */
export const MAX_FORMATTED_CHARS = 500_000;

const ZERO_WIDTH_MARK_OR_FORMAT = /^[\p{Mn}\p{Me}\p{Cf}]$/u;

function trimAscii(value: string): string {
  return value.replace(/^[ \t]+|[ \t]+$/g, "");
}

function escapeCellPreserveUnicodeSpace(value: string): string {
  return trimAscii(value).replace(
    /(\\*)\|/g,
    (_, slashes: string) => "\\".repeat(slashes.length * 2 + 1) + "|",
  );
}

/**
 * GFM の 1 行をエスケープされていない `|` で分割する。
 * 外枠の `|` とセル前後の ASCII 空白・タブだけを除き、全角空白・NBSP・バックスラッシュ記法は原文を保つ。
 */
function splitRawCells(line: string): string[] {
  const trimmed = trimAscii(line);
  const splits: number[] = [];
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === "\\") i++;
    else if (trimmed[i] === "|") splits.push(i);
  }
  if (splits.length === 0) return [trimmed];
  if (trimmed === "|") return [""];

  const segments: string[] = [];
  let start = 0;
  for (const pos of splits) {
    segments.push(trimmed.slice(start, pos));
    start = pos + 1;
  }
  segments.push(trimmed.slice(start));

  if (splits[0] === 0) segments.shift();
  if (splits[splits.length - 1] === trimmed.length - 1) segments.pop();
  return segments.map(trimAscii);
}

function parseSeparator(cell: string): Alignment | undefined {
  if (!/^:?-+:?$/.test(cell)) return undefined;
  if (cell.startsWith(":")) return cell.endsWith(":") ? "center" : "left";
  return cell.endsWith(":") ? "right" : null;
}

function isZeroWidth(ch: string, cp: number): boolean {
  return (
    ZERO_WIDTH_MARK_OR_FORMAT.test(ch) ||
    (cp >= 0x1160 && cp <= 0x11ff) ||
    (cp >= 0xd7b0 && cp <= 0xd7ff)
  );
}

function isFullWidth(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x231a ||
    cp === 0x231b ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x23e9 && cp <= 0x23f3) ||
    (cp >= 0x23f8 && cp <= 0x23fa) ||
    cp === 0x25fd ||
    cp === 0x25fe ||
    (cp >= 0x2600 && cp <= 0x27bf) ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xa000 && cp <= 0xa4cf) ||
    (cp >= 0xa960 && cp <= 0xa97f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff01 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1b000 && cp <= 0x1b2ff) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

/** 等幅フォント上の表示幅（半角 1・全角 2・結合文字など 0）。 */
export function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (isZeroWidth(ch, cp)) continue;
    width += isFullWidth(cp) ? 2 : 1;
  }
  return width;
}

interface PreparedTable {
  rows: string[][];
  align: Alignment[];
  widths: number[];
  cellWidths: number[][];
}

function prepareTable(rows: string[][], align: Alignment[]): PreparedTable | null {
  const colCount = align.length;
  if (rows.length === 0 || colCount === 0 || rows.length * colCount > MAX_CELLS) return null;

  const widths = Array<number>(colCount).fill(MIN_COLUMN_WIDTH);
  const cellWidths: number[][] = [];
  for (const row of rows) {
    const rowWidths: number[] = [];
    for (let col = 0; col < colCount; col++) {
      const w = displayWidth(row[col]!);
      rowWidths.push(w);
      if (w > widths[col]!) widths[col] = w;
    }
    cellWidths.push(rowWidths);
  }

  // 空白文字列を生成する前に出力の UTF-16 長を見積もり、上限超なら早期に止める。
  const rowLineOverhead = 3 * colCount + 1;
  let total = rowLineOverhead;
  for (let col = 0; col < colCount; col++) total += widths[col]!;
  if (total > MAX_FORMATTED_CHARS) return null;

  for (let r = 0; r < rows.length; r++) {
    total += 1 + rowLineOverhead;
    const row = rows[r]!;
    const rowW = cellWidths[r]!;
    for (let col = 0; col < colCount; col++) {
      total += row[col]!.length + Math.max(0, widths[col]! - rowW[col]!);
      if (total > MAX_FORMATTED_CHARS) return null;
    }
  }

  return { rows, align, widths, cellWidths };
}

function parseTableForFormat(source: string): PreparedTable | null {
  const lines = source.split(/\r?\n/);
  if (lines.length < 2 || lines.length - 1 > MAX_CELLS) return null;

  const sepRaw = splitRawCells(lines[1]!);
  const width = sepRaw.length;
  if (width === 0 || (lines.length - 1) * width > MAX_CELLS) return null;

  const align: Alignment[] = [];
  for (const cell of sepRaw) {
    const parsed = parseSeparator(cell);
    if (parsed === undefined) return null;
    align.push(parsed);
  }

  const header = splitRawCells(lines[0]!);
  if (header.length !== width) return null;

  const rows: string[][] = [header];
  for (let i = 2; i < lines.length; i++) {
    const cells = splitRawCells(lines[i]!);
    if (cells.length > width) return null;
    while (cells.length < width) cells.push("");
    rows.push(cells);
  }

  return prepareTable(rows, align);
}

function separatorCell(align: Alignment, width: number): string {
  const w = Math.max(MIN_COLUMN_WIDTH, width);
  if (align === "left") return ":" + "-".repeat(w - 1);
  if (align === "right") return "-".repeat(w - 1) + ":";
  if (align === "center") return ":" + "-".repeat(w - 2) + ":";
  return "-".repeat(w);
}

function padCell(text: string, cellWidth: number, align: Alignment, width: number): string {
  const pad = Math.max(0, width - cellWidth);
  if (align === "right") return " ".repeat(pad) + text;
  if (align === "center") {
    const left = Math.floor(pad / 2);
    return " ".repeat(left) + text + " ".repeat(pad - left);
  }
  return text + " ".repeat(pad);
}

function joinRow(cells: string[]): string {
  return "| " + cells.join(" | ") + " |";
}

function renderPrepared({ rows, align, widths, cellWidths }: PreparedTable): string {
  const formatted = rows.map((row, r) =>
    joinRow(
      row.map((cell, col) => padCell(cell, cellWidths[r]![col]!, align[col] ?? null, widths[col]!)),
    ),
  );
  const separator = joinRow(align.map((a, col) => separatorCell(a, widths[col]!)));
  formatted.splice(1, 0, separator);
  return formatted.join("\n");
}

/** パース済みの表を列幅に合わせて桁揃えした GFM 文字列へ整形する。 */
export function formatAlignedTable({ rows, align }: TableData): string {
  if (rows.length === 0 || align.length === 0) return "";
  const escaped = rows.map((row) =>
    align.map((_, col) => escapeCellPreserveUnicodeSpace(row[col] ?? "")),
  );
  const prepared = prepareTable(escaped, align);
  return prepared ? renderPrepared(prepared) : "";
}

/** 空白を展開せずに、GFM 表テキストが安全に桁揃え整形できるか判定する。 */
export function canFormatTableSource(source: string): boolean {
  return parseTableForFormat(source) !== null;
}

/** GFM の表テキストを桁揃え整形する。非対応・列数超過・出力長上限超の場合は null。 */
export function formatTableSource(source: string): string | null {
  const prepared = parseTableForFormat(source);
  return prepared ? renderPrepared(prepared) : null;
}
