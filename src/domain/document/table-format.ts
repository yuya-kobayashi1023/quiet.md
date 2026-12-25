/**
 * GFM の表を全角・半角の表示幅に合わせて桁揃え整形する純粋ロジック（IDEA-019）。
 *
 * - 既存の最小整形 `formatTable`（ADR-031 のテーブル GUI 編集用）は変えず、
 *   明示実行の「表を整形」と将来の IDEA-011（Tab セル移動）で共有できる桁揃え処理を提供する。
 * - 区切りの空白は GFM に合わせて ASCII の半角空白・タブだけを除き、全角空白（U+3000）や NBSP を保つ。
 * - 見出し・区切りより列数が多い行を含む表は、列の新設やセルの切り捨てを避けるため対象外とする。
 * - 空白の展開前に出力文字数を見積もり、上限（`MAX_FORMATTED_CHARS`）を超える表は対象外とする。
 */

import { parseGfmAst } from "./headings";
import { MAX_CELLS, type Alignment, type TableData } from "./table";

const MIN_COLUMN_WIDTH = 3;
/** 1 セルだけ極端に長い表を全行へ展開してメモリ・文字列上限を圧迫しないための出力文字数上限。 */
export const MAX_FORMATTED_CHARS = 500_000;
/** 同一非空ブロック内で表ヘッダー直前の非表行を検証する際の最大行数。 */
const MAX_PREFIX_LINES = 200;

const ZERO_WIDTH_MARK_OR_FORMAT = /^[\p{Mn}\p{Me}\p{Cf}]$/u;

export interface TableSpan {
  from: number;
  to: number;
}

export interface DocumentLineReader {
  readonly lineCount: number;
  readonly length: number;
  lineNumberAt(pos: number): number;
  lineInfo(lineNumber: number): { from: number; to: number; text: string };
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

const HTML_TYPE1_OPEN = /^<(?:pre|script|style|textarea)(?:[ \t>]|$)/i;
const HTML_TYPE1_CLOSE = /<\/(?:pre|script|style|textarea)>/i;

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

/** 行頭の空白・タブを CommonMark の列幅（タブは 4 の倍数へ展開）で数え、最初の非空白位置も返す。 */
function leadingIndent(text: string): { cols: number; index: number } {
  let cols = 0;
  let i = 0;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (code === 0x20) {
      cols += 1;
      i++;
    } else if (code === 0x09) {
      cols += 4 - (cols % 4);
      i++;
    } else {
      break;
    }
  }
  return { cols, index: i };
}

/** 行が CommonMark リスト項目を開始する場合、その本文インデント列と空項目かを返す。 */
function detectListMarker(
  text: string,
  startIndex: number,
  startCols: number,
): { contentCol: number; empty: boolean } | null {
  if (startIndex >= text.length) return null;
  const ch = text.charCodeAt(startIndex);
  let markerEnd = -1;
  if (ch === 45 /* - */ || ch === 42 /* * */ || ch === 43 /* + */) {
    markerEnd = startIndex + 1;
  } else if (ch >= 48 && ch <= 57) {
    let j = startIndex;
    while (j < text.length && text.charCodeAt(j) >= 48 && text.charCodeAt(j) <= 57 && j - startIndex < 9) {
      j++;
    }
    if (j < text.length && (text.charCodeAt(j) === 46 /* . */ || text.charCodeAt(j) === 41 /* ) */)) {
      markerEnd = j + 1;
    }
  }
  if (markerEnd === -1) return null;

  const markerWidth = markerEnd - startIndex;
  // テーマティックブレーク（`---`, `***` 等）はリストではない。
  if (markerEnd < text.length && !isAsciiBlankCode(text.charCodeAt(markerEnd))) return null;

  // マーカー直後の空白を数える（CommonMark §5.2）。
  let afterCols = startCols + markerWidth;
  let k = markerEnd;
  let blankCols = 0;
  while (k < text.length) {
    const c = text.charCodeAt(k);
    if (c === 0x20) {
      blankCols += 1;
      afterCols += 1;
      k++;
    } else if (c === 0x09) {
      const step = 4 - (afterCols % 4);
      blankCols += step;
      afterCols += step;
      k++;
    } else {
      break;
    }
  }
  if (k >= text.length) {
    return { contentCol: startCols + markerWidth + 1, empty: true };
  }
  // マーカー後に 5 列以上の空白がある場合はインデントコード開始となり、内容列は +1。
  const contentCol = blankCols >= 5 ? startCols + markerWidth + 1 : afterCols;
  return { contentCol, empty: false };
}

/** 行が CommonMark HTML ブロック（type 1〜5: 空行をまたいで継続し得る種別）を開始するか。 */
function detectCrossBlankHtmlBlock(text: string, startIndex: number): 0 | 1 | 2 | 3 | 4 | 5 {
  if (startIndex >= text.length || text.charCodeAt(startIndex) !== 60 /* < */) return 0;
  const sub = text.slice(startIndex);
  if (sub.startsWith("<!--")) return sub.includes("-->") ? 0 : 2;
  if (sub.startsWith("<?")) return sub.includes("?>") ? 0 : 3;
  if (sub.startsWith("<![CDATA[")) return sub.includes("]]>") ? 0 : 5;
  if (sub.length >= 3 && sub.charCodeAt(1) === 33 /* ! */) {
    const third = sub.charCodeAt(2);
    if ((third >= 65 && third <= 90) || (third >= 97 && third <= 122)) {
      return sub.includes(">") ? 0 : 4;
    }
  }
  if (HTML_TYPE1_OPEN.test(sub)) {
    return HTML_TYPE1_CLOSE.test(sub) ? 0 : 1;
  }
  return 0;
}

function closesCrossBlankHtmlBlock(text: string, htmlType: 1 | 2 | 3 | 4 | 5): boolean {
  if (htmlType === 1) return HTML_TYPE1_CLOSE.test(text);
  if (htmlType === 2) return text.includes("-->");
  if (htmlType === 3) return text.includes("?>");
  if (htmlType === 4) return text.includes(">");
  return text.includes("]]>");
}

/** 行がコードフェンス開きなら `{ char, len }` を返す。 */
function detectFenceOpen(
  text: string,
  startIndex: number,
): { char: 96 | 126; len: number } | null {
  if (startIndex + 2 >= text.length) return null;
  const ch = text.charCodeAt(startIndex);
  if (ch !== 96 /* ` */ && ch !== 126 /* ~ */) return null;
  let i = startIndex;
  while (i < text.length && text.charCodeAt(i) === ch) i++;
  const len = i - startIndex;
  if (len < 3) return null;
  if (ch === 96) {
    for (let j = i; j < text.length; j++) {
      if (text.charCodeAt(j) === 96) return null;
    }
  }
  return { char: ch, len };
}

function isFenceCloseLine(
  text: string,
  startIndex: number,
  indentCols: number,
  maxIndentCols: number,
  fenceChar: 96 | 126,
  fenceLen: number,
): boolean {
  if (indentCols > maxIndentCols) return false;
  let i = startIndex;
  while (i < text.length && text.charCodeAt(i) === fenceChar) i++;
  if (i - startIndex < fenceLen) return false;
  return isAsciiBlankRange(text, i, text.length);
}

/**
 * 空行をまたいで継続し得る上位ブロック（未閉フェンス・HTML ブロック type 1〜5・ルーズリスト）
 * の内側に `blockStartLine` が入っていないかを線形 O(blockStartLine) で判定する。
 *
 * 通常の表行や段落行は先頭 1 文字の検査だけで素通りするため、前に 8,000 行の表があっても 1 ms 未満で終わる。
 */
function isTopLevelAtBlockStart(
  reader: DocumentLineReader,
  blockStartLine: number,
  blockStartIndentCols: number,
): boolean {
  if (blockStartLine <= 1) return true;

  let fence: { char: 96 | 126; len: number; listCol: number | null } | null = null;
  let htmlType: 0 | 1 | 2 | 3 | 4 | 5 = 0;
  let htmlListCol: number | null = null;
  let activeListCol: number | null = null;
  let prevBlank = true;
  let emptyListPendingBlank = false;

  for (let lineNum = 1; lineNum < blockStartLine; lineNum++) {
    const text = reader.lineInfo(lineNum).text;
    const { cols, index } = leadingIndent(text);
    const blank = index >= text.length;

    if (fence !== null) {
      if (blank) {
        prevBlank = true;
        continue;
      }
      if (fence.listCol !== null && cols < fence.listCol) {
        // リスト項目が閉じたため、その内側のフェンスも終了している。
        fence = null;
        activeListCol = null;
      } else {
        const maxCloseIndent = (fence.listCol ?? 0) + 3;
        if (isFenceCloseLine(text, index, cols, maxCloseIndent, fence.char, fence.len)) {
          fence = null;
        }
        prevBlank = false;
        continue;
      }
    }

    if (htmlType !== 0) {
      if (blank) {
        prevBlank = true;
        continue;
      }
      if (htmlListCol !== null && cols < htmlListCol) {
        htmlType = 0;
        htmlListCol = null;
        activeListCol = null;
      } else {
        if (closesCrossBlankHtmlBlock(text, htmlType)) {
          htmlType = 0;
          htmlListCol = null;
        }
        prevBlank = false;
        continue;
      }
    }

    if (blank) {
      if (emptyListPendingBlank) {
        activeListCol = null;
        emptyListPendingBlank = false;
      }
      prevBlank = true;
      continue;
    }

    if (prevBlank && activeListCol !== null && cols < activeListCol) {
      activeListCol = null;
    }
    emptyListPendingBlank = false;

    const first = text.charCodeAt(index);

    // 1) トップレベル（またはリスト内）リスト項目の開始を最小限に追跡。
    if (cols <= 3 && (first === 45 || first === 42 || first === 43 || (first >= 48 && first <= 57))) {
      // テーマティックブレーク（`---` / `***`）はリスト開始ではない。
      const list = detectListMarker(text, index, cols);
      if (list) {
        if (activeListCol === null || cols < activeListCol) {
          activeListCol = list.contentCol;
        }
        emptyListPendingBlank = list.empty;
        prevBlank = false;
        continue;
      }
    }

    // 2) 空行をまたぐ HTML ブロック（type 1〜5）の開始。
    const baseCol = activeListCol !== null && cols >= activeListCol ? activeListCol : 0;
    if (first === 60 /* < */ && cols <= baseCol + 3) {
      const openedHtml = detectCrossBlankHtmlBlock(text, index);
      if (openedHtml !== 0) {
        htmlType = openedHtml;
        htmlListCol = activeListCol !== null && cols >= activeListCol ? activeListCol : null;
        prevBlank = false;
        continue;
      }
    }

    // 3) コードフェンスの開始。
    if ((first === 96 /* ` */ || first === 126 /* ~ */) && cols <= baseCol + 3) {
      const openedFence = detectFenceOpen(text, index);
      if (openedFence) {
        fence = {
          char: openedFence.char,
          len: openedFence.len,
          listCol: activeListCol !== null && cols >= activeListCol ? activeListCol : null,
        };
        prevBlank = false;
        continue;
      }
    }

    prevBlank = false;
  }

  if (fence !== null && (fence.listCol === null || blockStartIndentCols >= fence.listCol)) {
    return false;
  }
  if (htmlType !== 0 && (htmlListCol === null || blockStartIndentCols >= htmlListCol)) {
    return false;
  }
  if (activeListCol !== null && blockStartIndentCols >= activeListCol) {
    return false;
  }
  return true;
}

/**
 * 確定済みの GFM 表ヘッダー＋区切り行の後ろに、指定行がデータ行として継続できるか判定する。
 *
 * `micromark` + `micromark-extension-gfm` の全 `document` / `flowInitial` / `flow` 開始文字
 * （空行・4 空白/タブ・`#`・`*`・`+`・`-`・`0-9`・`<`・`>`・`[`・`_`・`` ` ``・`~`）以外は
 * 数学的に表を中断できないため O(1) で true を返し、曖昧な行だけ 3 行の `parseGfmAst` で厳密判定する。
 */
function isGfmTableBodyRow(line: string, rowCache: Map<string, boolean>): boolean {
  let i = 0;
  let spaces = 0;
  while (i < line.length && line.charCodeAt(i) === 0x20 && spaces < 3) {
    i++;
    spaces++;
  }
  // 空行・4 空白以上・先頭タブは表を終了する。
  if (i >= line.length || isAsciiBlankCode(line.charCodeAt(i))) return false;

  const c = line.charCodeAt(i);
  if (
    c !== 35 && // #
    c !== 42 && // *
    c !== 43 && // +
    c !== 45 && // -
    c !== 60 && // <
    c !== 62 && // >
    c !== 91 && // [
    c !== 95 && // _
    c !== 96 && // `
    c !== 126 && // ~
    !(c >= 48 && c <= 57) // 0-9
  ) {
    return true;
  }

  if (c === 62 /* > */) return false;
  if (c === 91 /* [ */ && line.charCodeAt(i + 1) !== 94 /* ^ */) return true;
  if (c === 43 /* + */ && i + 1 < line.length && !isAsciiBlankCode(line.charCodeAt(i + 1))) {
    return true;
  }
  if (c === 35 /* # */) {
    let j = i;
    while (j < line.length && line.charCodeAt(j) === 35 && j - i < 7) j++;
    if (j - i > 6 || (j < line.length && !isAsciiBlankCode(line.charCodeAt(j)))) return true;
  }
  if (c === 96 /* ` */ || c === 126 /* ~ */) {
    if (line.charCodeAt(i + 1) !== c || line.charCodeAt(i + 2) !== c) return true;
  }
  if (c >= 48 && c <= 57) {
    let j = i;
    while (j < line.length && line.charCodeAt(j) >= 48 && line.charCodeAt(j) <= 57 && j - i < 9) {
      j++;
    }
    const delim = line.charCodeAt(j);
    if (
      (delim !== 46 /* . */ && delim !== 41 /* ) */) ||
      (j + 1 < line.length && !isAsciiBlankCode(line.charCodeAt(j + 1)))
    ) {
      return true;
    }
  }

  const cached = rowCache.get(line);
  if (cached !== undefined) return cached;

  const tree = parseGfmAst(`a\n|-|\n${line}`);
  const continues =
    tree.children.length === 1 &&
    tree.children[0]?.type === "table" &&
    tree.children[0].children.length === 2;
  rowCache.set(line, continues);
  return continues;
}

/**
 * 同一非空ブロック内の `[prefixStart .. headerLine + 1]` だけを `parseGfmAst` で検証し、
 * `headerLine`・`headerLine + 1` がトップレベル GFM 表のヘッダー＋区切り行であれば列数を返す。
 */
function verifyTopLevelTableHead(
  reader: DocumentLineReader,
  prefixStart: number,
  headerLine: number,
): number | null {
  if (headerLine - prefixStart > MAX_PREFIX_LINES) return null;
  const lines: string[] = [];
  for (let n = prefixStart; n <= headerLine + 1; n++) {
    lines.push(reader.lineInfo(n).text);
  }
  const slice = lines.join("\n");
  const tree = parseGfmAst(slice);
  const last = tree.children[tree.children.length - 1];
  if (!last || last.type !== "table" || last.children.length !== 1) return null;

  const expectedStartLine = headerLine - prefixStart + 1;
  const expectedEndLine = expectedStartLine + 1;
  if (
    last.position?.start.line !== expectedStartLine ||
    last.position?.end.line !== expectedEndLine
  ) {
    return null;
  }

  const rawStart = last.position.start.offset;
  const rawEnd = last.position.end.offset;
  if (rawStart == null || rawEnd == null || rawStart < 0 || rawEnd > slice.length) return null;

  const lineStart = rawStart === 0 ? 0 : slice.lastIndexOf("\n", rawStart - 1) + 1;
  if (!isLeadingTableIndent(slice, lineStart, rawStart)) return null;
  if (!isAsciiBlankRange(slice, rawEnd, slice.length)) return null;

  const colCount = last.children[0]?.children.length ?? 0;
  return colCount > 0 ? colCount : null;
}

/**
 * `DocumentLineReader` 上の指定位置を含む、整形対象上限内のトップレベル GFM 表の正確な範囲を返す。
 *
 * - セクション全体や無関係な巨大表は `parseGfmAst` へ渡さず、カーソル周辺の局所ブロックだけを検証する。
 * - `MAX_CELLS` を超える巨大表は上限超過を検出した時点で即座に打ち切り `undefined` を返す。
 * - 表外のインデントコード・脚注定義・4 字下げ区切り行・入れ子表・未閉フェンス・HTML ブロック等は除外する。
 */
export function findTopLevelGfmTableRangeInReader(
  reader: DocumentLineReader,
  pos: number,
): TableSpan | undefined {
  if (reader.length === 0 || pos < 0 || pos > reader.length) return undefined;

  const curLine = reader.lineNumberAt(pos);
  const curInfo = reader.lineInfo(curLine);
  if (isAsciiBlankLine(curInfo.text)) return undefined;

  // 1) 直前の空行まで上方向へ局所走査（上限超過の巨大ブロックは即座に打ち切る）。
  let blockStartLine = curLine;
  let linesAbove = 0;
  while (blockStartLine > 1) {
    const prevText = reader.lineInfo(blockStartLine - 1).text;
    if (isAsciiBlankLine(prevText)) break;
    blockStartLine--;
    linesAbove++;
    if (linesAbove > MAX_CELLS + 2) return undefined;
  }

  // 2) 空行をまたぐ上位ブロック（フェンス・HTML ブロック・ルーズリスト）の内側なら対象外。
  const blockStartIndent = leadingIndent(reader.lineInfo(blockStartLine).text).cols;
  if (!isTopLevelAtBlockStart(reader, blockStartLine, blockStartIndent)) return undefined;

  // 3) 同一非空ブロック内で `curLine` を含むトップレベル GFM 表を局所特定する。
  const rowCache = new Map<string, boolean>();
  let prefixStart = blockStartLine;
  let lineNum = blockStartLine;

  while (lineNum <= curLine) {
    const hasDelimiterBelow =
      lineNum + 1 <= reader.lineCount &&
      isPotentialGfmDelimiterLine(reader.lineInfo(lineNum + 1).text);

    if (hasDelimiterBelow) {
      const colCount = verifyTopLevelTableHead(reader, prefixStart, lineNum);
      if (colCount !== null) {
        const maxBodyRows = Math.floor(MAX_CELLS / colCount) - 1;
        let bodyRows = 0;
        let r = lineNum + 2;
        let exceeded = false;
        while (r <= reader.lineCount) {
          if (!isGfmTableBodyRow(reader.lineInfo(r).text, rowCache)) break;
          bodyRows++;
          if (bodyRows > maxBodyRows) {
            exceeded = true;
            if (curLine <= r) return undefined;
            // curLine がさらに下にある場合だけ、この巨大表の終わりを探す（上限 curLine まで）。
            r++;
            while (r <= curLine && isGfmTableBodyRow(reader.lineInfo(r).text, rowCache)) {
              r++;
            }
            if (r > curLine) return undefined;
            break;
          }
          r++;
        }

        if (!exceeded) {
          const endLine = lineNum + 1 + bodyRows;
          if (curLine <= endLine) {
            const from = reader.lineInfo(lineNum).from;
            const to = reader.lineInfo(endLine).to;
            return pos >= from && pos <= to ? { from, to } : undefined;
          }
          prefixStart = endLine + 1;
          lineNum = endLine + 1;
          continue;
        }

        prefixStart = r;
        lineNum = r;
        continue;
      }
    }

    lineNum++;
  }

  return undefined;
}

function createStringLineReader(doc: string): DocumentLineReader {
  const starts: number[] = [0];
  for (let i = 0; i < doc.length; i++) {
    if (doc.charCodeAt(i) === 10 /* \n */) starts.push(i + 1);
  }
  const lineCount = starts.length;
  return {
    lineCount,
    length: doc.length,
    lineNumberAt(pos) {
      let lo = 0;
      let hi = lineCount - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (starts[mid]! <= pos) lo = mid;
        else hi = mid - 1;
      }
      return lo + 1;
    },
    lineInfo(lineNumber) {
      const idx = lineNumber - 1;
      const from = starts[idx]!;
      const rawEnd = idx + 1 < lineCount ? starts[idx + 1]! - 1 : doc.length;
      const to = rawEnd > from && doc.charCodeAt(rawEnd - 1) === 13 ? rawEnd - 1 : rawEnd;
      return { from, to, text: doc.slice(from, to) };
    },
  };
}

/**
 * 文書本文中の指定位置を含む、整形対象上限内のトップレベル GFM 表の正確な範囲を返す。
 *
 * `renderMarkdown` と同じ `remark-parse` + `remark-gfm` で局所境界を確定し、
 * 表外のインデントコード・脚注定義・4 字下げ区切り行などを巻き込まない。
 * 境界が確定できない場合や `MAX_CELLS` 超の巨大表は `undefined` を返す。
 */
export function findTopLevelGfmTableRange(doc: string, pos: number): TableSpan | undefined {
  if (doc.length === 0 || pos < 0 || pos > doc.length) return undefined;
  return findTopLevelGfmTableRangeInReader(createStringLineReader(doc), pos);
}
