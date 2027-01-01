/**
 * GFM の表を全角・半角の表示幅に合わせて桁揃え整形する純粋ロジック（IDEA-019）。
 *
 * - 既存の最小整形 `formatTable`（ADR-031 のテーブル GUI 編集用）は変えず、
 *   明示実行の「表を整形」と将来の IDEA-011（Tab セル移動）で共有できる桁揃え処理を提供する。
 * - 区切りの空白は GFM に合わせて ASCII の半角空白・タブだけを除き、全角空白（U+3000）や NBSP を保つ。
 * - 見出し・区切りより列数が多い行を含む表は、列の新設やセルの切り捨てを避けるため対象外とする。
 * - 空白の展開前に出力文字数を見積もり、上限（`MAX_FORMATTED_CHARS`）を超える表は対象外とする。
 */

import { parseBlockAst, parseGfmAst } from "./headings";
import { MAX_CELLS, type Alignment, type TableData } from "./table";

const MIN_COLUMN_WIDTH = 3;
/** 1 セルだけ極端に長い表を全行へ展開してメモリ・文字列上限を圧迫しないための出力文字数上限。 */
export const MAX_FORMATTED_CHARS = 500_000;
/** 同一非空ブロック内で表ヘッダー直前の非表行を検証する際の最大行数。 */
const MAX_PREFIX_LINES = 200;
/** 空行をまたぐ先行文脈を実 CommonMark ブロックパーサで検証する際の最大文字数上限。 */
const MAX_CONTEXT_PREFIX_CHARS = 500_000;
const MAX_CONTEXT_CACHE = 8;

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

const PROBE_TOKEN = "QUIET_TOPLEVEL_PROBE";
const blockContextCache = new Map<string, number | null>();

/** CommonMark 0.31 §4.6 Condition 1（raw HTML ブロック）。 */
const HTML_RAW_NAMES = new Set(["pre", "script", "style", "textarea"]);
/** CommonMark 0.31 §4.6 Condition 6（ブロックタグ HTML ブロック）。 */
const HTML_BLOCK_NAMES = new Set([
  "address",
  "article",
  "aside",
  "base",
  "basefont",
  "blockquote",
  "body",
  "caption",
  "center",
  "col",
  "colgroup",
  "dd",
  "details",
  "dialog",
  "dir",
  "div",
  "dl",
  "dt",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "frame",
  "frameset",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "head",
  "header",
  "hr",
  "html",
  "iframe",
  "legend",
  "li",
  "link",
  "main",
  "menu",
  "menuitem",
  "nav",
  "noframes",
  "ol",
  "optgroup",
  "option",
  "p",
  "param",
  "search",
  "section",
  "summary",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "title",
  "tr",
  "track",
  "ul",
]);

function isAsciiAlpha(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiAlnum(code: number): boolean {
  return isAsciiAlpha(code) || (code >= 48 && code <= 57);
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

/**
 * 先行行 `1 .. beforeLine - 1` の中に、空行をまたいで `targetIndentCols` の行を囲み得る
 * CommonMark / GFM ブロックの開始文字が 1 つでも存在するかを線形 O(N) で確認する。
 *
 * 状態遷移を手書きせず、該当行が 0 件のときだけ解析を省く健全な十分条件として使う。
 */
function hasCrossBlankContextTrigger(
  reader: DocumentLineReader,
  beforeLine: number,
  targetIndentCols: number,
): boolean {
  const checkLists = targetIndentCols >= 1;
  const checkFootnotes = targetIndentCols >= 4;

  for (let lineNum = 1; lineNum < beforeLine; lineNum++) {
    const text = reader.lineInfo(lineNum).text;
    let i = 0;
    while (i < text.length && isAsciiBlankCode(text.charCodeAt(i))) i++;
    if (i >= text.length) continue;

    const c = text.charCodeAt(i);
    // フェンス（``` / ~~~）または HTML ブロック（<）は列 0 に対しても空行をまたぎ得る。
    if (c === 60 /* < */) return true;
    if ((c === 96 /* ` */ || c === 126 /* ~ */) && text.charCodeAt(i + 1) === c && text.charCodeAt(i + 2) === c) {
      return true;
    }
    // 字下げされた行はリスト項目の継続になり得る。
    if (
      checkLists &&
      (c === 45 /* - */ || c === 42 /* * */ || c === 43 /* + */ || (c >= 48 && c <= 57))
    ) {
      return true;
    }
    // 4 空白以上字下げされた行は GFM 脚注定義の継続にもなり得る。
    if (checkFootnotes && c === 91 /* [ */ && text.charCodeAt(i + 1) === 94 /* ^ */) {
      return true;
    }
  }
  return false;
}

/**
 * 本物の CommonMark + GFM 脚注ブロックパーサ（`parseBlockAst`）を使い、
 * `headerLine`（インデント 0〜3 空白）が上位コンテナや未閉鎖ブロックの内側に入らず
 * トップレベルで表を開始できるかを検証する。
 *
 * 戻り値: トップレベルであれば表ヘッダー検証の開始行（通常は `headerLine`、直前がトップレベル段落ならその先頭行）、
 * トップレベルでなければ `null`。
 */
function resolveTopLevelHeaderPrefixStart(
  reader: DocumentLineReader,
  blockStartLine: number,
  headerLine: number,
): number | null {
  if (blockStartLine <= 1) return blockStartLine;

  const headerText = reader.lineInfo(headerLine).text;
  const { cols: headerIndentCols, index: headerIndentIndex } = leadingIndent(headerText);
  const blockStartIndentCols = leadingIndent(reader.lineInfo(blockStartLine).text).cols;
  const maxIndentCols = Math.max(headerIndentCols, blockStartIndentCols);

  if (!hasCrossBlankContextTrigger(reader, blockStartLine, maxIndentCols)) {
    return blockStartLine;
  }

  let prefixLen = 0;
  for (let lineNum = 1; lineNum < headerLine; lineNum++) {
    prefixLen += reader.lineInfo(lineNum).text.length + 1;
    if (prefixLen > MAX_CONTEXT_PREFIX_CHARS) return null;
  }

  const parts: string[] = [];
  for (let lineNum = 1; lineNum < headerLine; lineNum++) {
    parts.push(reader.lineInfo(lineNum).text);
  }
  const prefix = parts.join("\n") + "\n";
  const indentWhitespace = headerText.slice(0, headerIndentIndex);
  const cacheKey = `${prefix}\0${indentWhitespace}`;

  const cached = blockContextCache.get(cacheKey);
  if (cached !== undefined) {
    blockContextCache.delete(cacheKey);
    blockContextCache.set(cacheKey, cached);
    return cached;
  }

  const probe = prefix + indentWhitespace + PROBE_TOKEN;
  const tree = parseBlockAst(probe);
  const last = tree.children[tree.children.length - 1];
  let result: number | null = null;
  if (last?.type === "paragraph" && last.position?.end.offset === probe.length) {
    const startLine = last.position.start.line;
    result = startLine >= blockStartLine && startLine <= headerLine ? startLine : headerLine;
  }

  if (blockContextCache.size >= MAX_CONTEXT_CACHE) {
    const oldest = blockContextCache.keys().next().value;
    if (oldest !== undefined) blockContextCache.delete(oldest);
  }
  blockContextCache.set(cacheKey, result);
  return result;
}

/** CommonMark §4.1 のテーマティックブレーク（`[-*_]` が 3 個以上＋空白・タブのみ）か。 */
function isThematicBreak(line: string, startIndex: number): boolean {
  const marker = line.charCodeAt(startIndex);
  let count = 0;
  for (let i = startIndex; i < line.length; i++) {
    const c = line.charCodeAt(i);
    if (c === marker) count++;
    else if (!isAsciiBlankCode(c)) return false;
  }
  return count >= 3;
}

/**
 * `micromark-extension-gfm-footnote` の `tokenizeDefinitionStart` と完全一致する
 * GFM 脚注定義開始（`[^label]:`）判定（線形 O(n)）。
 */
function isGfmFootnoteDefinitionStart(line: string, startIndex: number): boolean {
  if (
    startIndex + 3 >= line.length ||
    line.charCodeAt(startIndex) !== 91 /* [ */ ||
    line.charCodeAt(startIndex + 1) !== 94 /* ^ */
  ) {
    return false;
  }
  let i = startIndex + 2;
  let size = 0;
  let hasData = false;
  while (i < line.length) {
    const c = line.charCodeAt(i);
    if (size > 999 || c === 91 /* [ */ || isAsciiBlankCode(c)) return false;
    if (c === 93 /* ] */) {
      return hasData && i + 1 < line.length && line.charCodeAt(i + 1) === 58 /* : */;
    }
    hasData = true;
    size++;
    i++;
    if (c === 92 /* \ */ && i < line.length) {
      const next = line.charCodeAt(i);
      if (next === 91 || next === 92 || next === 93) {
        size++;
        i++;
      }
    }
  }
  return false;
}

/**
 * `micromark-core-commonmark` の `html-flow.js`（Condition 1〜7）と完全一致する
 * HTML ブロック開始判定（バックトラッキングなしの線形 O(n)）。
 */
function isCommonMarkHtmlFlowStart(line: string, startIndex: number): boolean {
  if (startIndex >= line.length || line.charCodeAt(startIndex) !== 60 /* < */) return false;
  let i = startIndex + 1;
  if (i >= line.length) return false;
  const second = line.charCodeAt(i);

  // Condition 3: `<?`
  if (second === 63 /* ? */) return true;

  // Condition 2 (`<!--`), 4 (`<![A-Za-z]`), 5 (`<![CDATA[`)
  if (second === 33 /* ! */) {
    i++;
    if (i >= line.length) return false;
    const third = line.charCodeAt(i);
    if (third === 45 /* - */) return i + 1 < line.length && line.charCodeAt(i + 1) === 45;
    if (third === 91 /* [ */) return line.startsWith("CDATA[", i + 1);
    return isAsciiAlpha(third);
  }

  let closingTag = false;
  if (second === 47 /* / */) {
    closingTag = true;
    i++;
    if (i >= line.length) return false;
  }

  if (!isAsciiAlpha(line.charCodeAt(i))) return false;
  const nameStart = i;
  i++;
  while (i < line.length) {
    const c = line.charCodeAt(i);
    if (c === 45 /* - */ || isAsciiAlnum(c)) i++;
    else break;
  }

  const next = i < line.length ? line.charCodeAt(i) : -1;
  if (next !== -1 && next !== 47 /* / */ && next !== 62 /* > */ && !isAsciiBlankCode(next)) {
    return false;
  }

  const tagName = line.slice(nameStart, i).toLowerCase();
  const slash = next === 47;
  // Condition 1: raw HTML tag (`<pre>`, `<script>`, `<style>`, `<textarea>`)
  if (!slash && !closingTag && HTML_RAW_NAMES.has(tagName)) return true;
  // Condition 6: block tag (`<div>`, `</p>`, `<div/>` 等)
  if (HTML_BLOCK_NAMES.has(tagName)) {
    if (slash) return i + 1 < line.length && line.charCodeAt(i + 1) === 62 /* > */;
    return true;
  }

  // Condition 7: complete closing tag (`</tag>` + optional blanks)
  if (closingTag) {
    while (i < line.length && isAsciiBlankCode(line.charCodeAt(i))) i++;
    if (i >= line.length || line.charCodeAt(i) !== 62 /* > */) return false;
    return isAsciiBlankRange(line, i + 1, line.length);
  }

  // Condition 7: complete open tag (`<tag ...>` + optional blanks、`html-flow.js` の状態機械と同一)
  type AttrState =
    | "attrNameBefore"
    | "attrName"
    | "attrNameAfter"
    | "attrValueBefore"
    | "attrValueUnquoted"
    | "attrValueQuoted"
    | "attrValueQuotedAfter"
    | "completeEnd";
  let state: AttrState = "attrNameBefore";
  let quote = 0;

  while (true) {
    const c = i < line.length ? line.charCodeAt(i) : -1;
    if (state === "attrNameBefore") {
      if (c === 47 /* / */) {
        i++;
        state = "completeEnd";
      } else if (c === 58 /* : */ || c === 95 /* _ */ || (c !== -1 && isAsciiAlpha(c))) {
        i++;
        state = "attrName";
      } else if (c !== -1 && isAsciiBlankCode(c)) {
        i++;
      } else {
        state = "completeEnd";
      }
    } else if (state === "attrName") {
      if (c === 45 || c === 46 || c === 58 || c === 95 || (c !== -1 && isAsciiAlnum(c))) {
        i++;
      } else {
        state = "attrNameAfter";
      }
    } else if (state === "attrNameAfter") {
      if (c === 61 /* = */) {
        i++;
        state = "attrValueBefore";
      } else if (c !== -1 && isAsciiBlankCode(c)) {
        i++;
      } else {
        state = "attrNameBefore";
      }
    } else if (state === "attrValueBefore") {
      if (c === -1 || c === 60 || c === 61 || c === 62 || c === 96) return false;
      if (c === 34 /* " */ || c === 39 /* ' */) {
        quote = c;
        i++;
        state = "attrValueQuoted";
      } else if (isAsciiBlankCode(c)) {
        i++;
      } else {
        state = "attrValueUnquoted";
      }
    } else if (state === "attrValueQuoted") {
      if (c === -1) return false;
      if (c === quote) {
        i++;
        state = "attrValueQuotedAfter";
      } else {
        i++;
      }
    } else if (state === "attrValueUnquoted") {
      if (
        c === -1 ||
        c === 34 ||
        c === 39 ||
        c === 47 ||
        c === 60 ||
        c === 61 ||
        c === 62 ||
        c === 96 ||
        isAsciiBlankCode(c)
      ) {
        state = "attrNameAfter";
      } else {
        i++;
      }
    } else if (state === "attrValueQuotedAfter") {
      if (c === 47 || c === 62 || (c !== -1 && isAsciiBlankCode(c))) {
        state = "attrNameBefore";
      } else {
        return false;
      }
    } else {
      // completeEnd
      if (c !== 62 /* > */) return false;
      return isAsciiBlankRange(line, i + 1, line.length);
    }
  }
}

/**
 * 確定済みの GFM 表ヘッダー＋区切り行の後ろに、指定行がデータ行として継続できるかを
 * `parseGfmAst` を一切呼ばず線形 O(lineLen) で厳密判定する。
 *
 * `micromark` + `micromark-extension-gfm` の全 `document` / `flowInitial` / `flow` 開始条件
 * （空行・4 空白/タブ・`>`・ATX 見出し・コードフェンス・テーマティックブレーク・
 * 箇条書き/番号付きリスト・GFM 脚注定義・HTML ブロック Condition 1〜7）と一致する。
 */
function isGfmTableBodyRow(line: string): boolean {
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

  // 引用（`>`）は必ず表を終了する。
  if (c === 62 /* > */) return false;

  // 箇条書き（`-`, `*`, `+`）とテーマティックブレーク（`---`, `***`, `___`）。
  if (c === 45 /* - */ || c === 42 /* * */) {
    if (i + 1 >= line.length || isAsciiBlankCode(line.charCodeAt(i + 1))) return false;
    return !isThematicBreak(line, i);
  }
  if (c === 95 /* _ */) {
    return !isThematicBreak(line, i);
  }
  if (c === 43 /* + */) {
    return i + 1 < line.length && !isAsciiBlankCode(line.charCodeAt(i + 1));
  }

  // 番号付きリスト（1〜9 桁の数字＋`.` または `)`＋空白・タブ・行末）。
  if (c >= 48 && c <= 57) {
    let j = i;
    while (j < line.length && line.charCodeAt(j) >= 48 && line.charCodeAt(j) <= 57 && j - i < 9) {
      j++;
    }
    const delim = j < line.length ? line.charCodeAt(j) : -1;
    if (
      (delim === 46 /* . */ || delim === 41 /* ) */) &&
      (j + 1 >= line.length || isAsciiBlankCode(line.charCodeAt(j + 1)))
    ) {
      return false;
    }
    return true;
  }

  // ATX 見出し（`#` 1〜6 個＋空白・タブ・行末）。
  if (c === 35 /* # */) {
    let j = i;
    while (j < line.length && line.charCodeAt(j) === 35 && j - i < 7) j++;
    if (j - i <= 6 && (j >= line.length || isAsciiBlankCode(line.charCodeAt(j)))) return false;
    return true;
  }

  // コードフェンス（3 連続以上の `` ` `` または `~`。バッククォートは info string に `` ` `` 不可）。
  if (c === 96 /* ` */ || c === 126 /* ~ */) {
    let j = i;
    while (j < line.length && line.charCodeAt(j) === c) j++;
    if (j - i >= 3) {
      if (c === 126) return false;
      let hasBacktick = false;
      for (let k = j; k < line.length; k++) {
        if (line.charCodeAt(k) === 96) {
          hasBacktick = true;
          break;
        }
      }
      if (!hasBacktick) return false;
    }
    return true;
  }

  // GFM 脚注定義（`[^label]:`）。通常のリンク参照定義は表を中断しない。
  if (c === 91 /* [ */) {
    return !isGfmFootnoteDefinitionStart(line, i);
  }

  // HTML ブロック（Condition 1〜7）。
  return !isCommonMarkHtmlFlowStart(line, i);
}

/** ヘッダー行＋区切り行が構文上 GFM 表見出しになり得るかを O(lineLen) で事前確認する。 */
function isCandidateTableHeadPair(headerLine: string, delimiterLine: string): number | null {
  if (!isPotentialGfmDelimiterLine(delimiterLine)) return null;
  const { cols } = leadingIndent(headerLine);
  if (cols > 3) return null;
  const sepCells = splitRawCells(delimiterLine);
  if (sepCells.length === 0) return null;
  for (const cell of sepCells) {
    if (parseSeparator(cell) === undefined) return null;
  }
  const headerCells = splitRawCells(headerLine);
  return headerCells.length === sepCells.length ? sepCells.length : null;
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
 * - 行ループ内で `parseGfmAst` を一切呼ばず（局所ヘッダー検証で最大 1 回のみ）、
 *   `MAX_CELLS` 超過時は即座に打ち切る。
 * - 空行をまたぐ先行文脈は手書き追跡せず、本物の CommonMark + GFM 脚注ブロックパーサ
 *   （`parseBlockAst`）で検証する。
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

  // 2) 同一非空ブロック内で `curLine` を含む候補表を O(1) 判定で特定し、
  //    見つかった 1 件だけ先行文脈（`parseBlockAst`）と表開始（`parseGfmAst` 最大 1 回）を厳密検証する。
  let lineNum = blockStartLine;
  while (lineNum <= curLine) {
    if (lineNum + 1 <= reader.lineCount) {
      const candidateCols = isCandidateTableHeadPair(
        reader.lineInfo(lineNum).text,
        reader.lineInfo(lineNum + 1).text,
      );
      if (candidateCols !== null) {
        const maxBodyRows = Math.floor(MAX_CELLS / candidateCols) - 1;
        let bodyRows = 0;
        let r = lineNum + 2;
        let exceeded = false;
        while (r <= reader.lineCount) {
          if (!isGfmTableBodyRow(reader.lineInfo(r).text)) break;
          bodyRows++;
          if (bodyRows > maxBodyRows) {
            exceeded = true;
            if (curLine <= r) return undefined;
            r++;
            while (r <= curLine && isGfmTableBodyRow(reader.lineInfo(r).text)) {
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
            const prefixStart = resolveTopLevelHeaderPrefixStart(reader, blockStartLine, lineNum);
            if (prefixStart === null) return undefined;
            const verifiedCols = verifyTopLevelTableHead(reader, prefixStart, lineNum);
            if (verifiedCols === null || verifiedCols !== candidateCols) return undefined;
            const from = reader.lineInfo(lineNum).from;
            const to = reader.lineInfo(endLine).to;
            return pos >= from && pos <= to ? { from, to } : undefined;
          }
          lineNum = endLine + 1;
          continue;
        }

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
