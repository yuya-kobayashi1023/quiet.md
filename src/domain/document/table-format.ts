/**
 * GFM の表を全角・半角の表示幅に合わせて桁揃え整形する純粋ロジック（IDEA-019）。
 *
 * - 既存の最小整形 `formatTable`（ADR-031 のテーブル GUI 編集用）は変えず、
 *   明示実行の「表を整形」と将来の IDEA-011（Tab セル移動）で共有できる桁揃え処理を提供する。
 * - 区切りの空白は GFM に合わせて ASCII の半角空白・タブだけを除き、全角空白（U+3000）や NBSP を保つ。
 * - 見出し・区切りより列数が多い行を含む表は、列の新設やセルの切り捨てを避けるため対象外とする。
 * - 空白の展開前に出力文字数を見積もり、上限（`MAX_FORMATTED_CHARS`）を超える表は対象外とする。
 */

import { parseGfmAst, splitMarkdownSections } from "./headings";
import { MAX_CELLS, type Alignment, type TableData } from "./table";

const MIN_COLUMN_WIDTH = 3;
/** 1 セルだけ極端に長い表を全行へ展開してメモリ・文字列上限を圧迫しないための出力文字数上限。 */
export const MAX_FORMATTED_CHARS = 500_000;

const ZERO_WIDTH_MARK_OR_FORMAT = /^[\p{Mn}\p{Me}\p{Cf}]$/u;

export interface TableSpan {
  from: number;
  to: number;
}

function isAsciiBlankCode(code: number): boolean {
  return code === 0x20 || code === 0x09;
}

/** GFM の空行（ASCII 半角空白・タブのみで構成される行）かを線形時間で判定する。 */
export function isAsciiBlankLine(line: string): boolean {
  for (let i = 0; i < line.length; i++) {
    if (!isAsciiBlankCode(line.charCodeAt(i))) return false;
  }
  return true;
}

/**
 * GFM の表区切り行になり得るか（行頭 0〜3 半角空白＋空白・タブ・`|`・`:`・`-` のみ、
 * かつ `-` と `|` または `:` を含む）を線形時間で判定する。
 */
export function isPotentialGfmDelimiterLine(line: string): boolean {
  let i = 0;
  let spaces = 0;
  while (i < line.length && line.charCodeAt(i) === 0x20 && spaces < 3) {
    i++;
    spaces++;
  }
  // 4 空白以上または先頭タブはインデントコード（区切り行にはならない）。
  if (i >= line.length || isAsciiBlankCode(line.charCodeAt(i))) return false;

  let hasDash = false;
  let hasPipeOrColon = false;
  for (; i < line.length; i++) {
    const code = line.charCodeAt(i);
    if (code === 0x2d /* - */) {
      hasDash = true;
    } else if (code === 0x7c /* | */ || code === 0x3a /* : */) {
      hasPipeOrColon = true;
    } else if (!isAsciiBlankCode(code)) {
      return false;
    }
  }
  return hasDash && hasPipeOrColon;
}

/** 両端の ASCII 半角空白・タブだけを線形時間で除く（全角空白・NBSP・内部空白は保つ）。 */
function trimAscii(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && isAsciiBlankCode(value.charCodeAt(start))) start++;
  while (end > start && isAsciiBlankCode(value.charCodeAt(end - 1))) end--;
  return start === 0 && end === value.length ? value : value.slice(start, end);
}

function escapeCellPreserveUnicodeSpace(value: string): string {
  const trimmed = trimAscii(value);
  if (!trimmed.includes("|")) return trimmed;
  let out = "";
  let slashes = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === "\\") {
      slashes++;
    } else if (ch === "|") {
      out += "\\".repeat(slashes * 2 + 1) + "|";
      slashes = 0;
    } else {
      if (slashes > 0) {
        out += "\\".repeat(slashes);
        slashes = 0;
      }
      out += ch;
    }
  }
  if (slashes > 0) out += "\\".repeat(slashes);
  return out;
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
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x00ad) {
      width += 1;
      continue;
    }
    const cp = text.codePointAt(i)!;
    if (cp > 0xffff) i++;
    const ch = cp > 0xffff ? text.slice(i - 1, i + 1) : text[i]!;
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

const MAX_TABLE_AST_CACHE = 8;
const MAX_TABLE_AST_CACHE_CHARS = 500_000;
const sectionTablesCache = new Map<string, TableSpan[]>();

function countLinesInSlice(text: string, from: number, to: number): number {
  let lines = 1;
  for (let i = from; i < to; i++) {
    if (text.charCodeAt(i) === 10 /* \n */) lines++;
  }
  return lines;
}

function isLeadingTableIndent(text: string, start: number, end: number): boolean {
  if (end - start > 3) return false;
  for (let i = start; i < end; i++) {
    if (text.charCodeAt(i) !== 0x20) return false;
  }
  return true;
}

function isAsciiBlankRange(text: string, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    if (!isAsciiBlankCode(text.charCodeAt(i))) return false;
  }
  return true;
}

function extractTopLevelGfmTables(sectionText: string): TableSpan[] {
  const cached = sectionTablesCache.get(sectionText);
  if (cached) {
    sectionTablesCache.delete(sectionText);
    sectionTablesCache.set(sectionText, cached);
    return cached;
  }

  const tree = parseGfmAst(sectionText);
  const spans: TableSpan[] = [];
  for (const node of tree.children) {
    if (node.type !== "table") continue;
    const rawStart = node.position?.start.offset;
    const rawEnd = node.position?.end.offset;
    if (
      rawStart == null ||
      rawEnd == null ||
      rawStart < 0 ||
      rawEnd > sectionText.length ||
      rawStart >= rawEnd
    ) {
      continue;
    }

    const lineStart = rawStart === 0 ? 0 : sectionText.lastIndexOf("\n", rawStart - 1) + 1;
    if (!isLeadingTableIndent(sectionText, lineStart, rawStart)) continue;

    const nl = sectionText.indexOf("\n", rawEnd);
    const lineEnd = nl === -1 ? sectionText.length : nl;
    const contentEnd =
      lineEnd > rawEnd && sectionText.charCodeAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd;
    if (!isAsciiBlankRange(sectionText, rawEnd, contentEnd)) continue;

    // 1 見出し行 + 1 区切り行 + N データ行 = node.children.length + 1 行と一致する場合だけ境界を確定する。
    if (countLinesInSlice(sectionText, lineStart, contentEnd) !== node.children.length + 1) {
      continue;
    }

    spans.push({ from: lineStart, to: contentEnd });
  }

  if (sectionText.length <= MAX_TABLE_AST_CACHE_CHARS) {
    if (sectionTablesCache.size >= MAX_TABLE_AST_CACHE) {
      const oldest = sectionTablesCache.keys().next().value;
      if (oldest !== undefined) sectionTablesCache.delete(oldest);
    }
    sectionTablesCache.set(sectionText, spans);
  }
  return spans;
}

function lineBoundsAt(doc: string, pos: number): { start: number; end: number; contentEnd: number } {
  const start = pos === 0 ? 0 : doc.lastIndexOf("\n", pos - 1) + 1;
  const nl = doc.indexOf("\n", pos);
  const end = nl === -1 ? doc.length : nl;
  const contentEnd = end > start && doc.charCodeAt(end - 1) === 13 ? end - 1 : end;
  return { start, end, contentEnd };
}

function hasNearbyGfmDelimiter(doc: string, pos: number): boolean {
  const cur = lineBoundsAt(doc, pos);
  const curLine = doc.slice(cur.start, cur.contentEnd);
  if (isAsciiBlankLine(curLine)) return false;
  if (isPotentialGfmDelimiterLine(curLine)) return true;

  if (cur.end < doc.length) {
    const next = lineBoundsAt(doc, cur.end + 1);
    if (isPotentialGfmDelimiterLine(doc.slice(next.start, next.contentEnd))) return true;
  }

  let cursor = cur.start;
  while (cursor > 0) {
    const prev = lineBoundsAt(doc, cursor - 1);
    const prevLine = doc.slice(prev.start, prev.contentEnd);
    if (isAsciiBlankLine(prevLine)) break;
    if (isPotentialGfmDelimiterLine(prevLine)) return true;
    cursor = prev.start;
  }
  return false;
}

/**
 * 文書本文中の指定位置を含むトップレベル GFM 表の正確な範囲を返す。
 *
 * `renderMarkdown` と同じ `remark-parse` + `remark-gfm` で境界を確定し、
 * 表外のインデントコード・脚注定義・4 字下げ区切り行などを巻き込まない。
 * 境界が確定できない場合は undefined を返す。
 */
export function findTopLevelGfmTableRange(doc: string, pos: number): TableSpan | undefined {
  if (doc.length === 0 || pos < 0 || pos > doc.length) return undefined;
  if (!hasNearbyGfmDelimiter(doc, pos)) return undefined;

  const sections = splitMarkdownSections(doc);
  let targetSection = sections[sections.length - 1];
  for (let i = 0; i < sections.length; i++) {
    const s = sections[i]!;
    const sectionEnd = s.startOffset + s.text.length;
    const isLast = i === sections.length - 1;
    if (pos >= s.startOffset && (isLast ? pos <= sectionEnd : pos < sectionEnd)) {
      targetSection = s;
      break;
    }
  }
  if (!targetSection) return undefined;

  const localPos = pos - targetSection.startOffset;
  const spans = extractTopLevelGfmTables(targetSection.text);
  for (const span of spans) {
    if (localPos >= span.from && localPos <= span.to) {
      return {
        from: targetSection.startOffset + span.from,
        to: targetSection.startOffset + span.to,
      };
    }
  }
  return undefined;
}
