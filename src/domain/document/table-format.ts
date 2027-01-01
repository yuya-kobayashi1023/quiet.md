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
/** 同一非空ブロック内で表ヘッダー直前の非表行を無圧縮のまま検証する最大行数。 */
const MAX_PREFIX_LINES = 200;
/** 空行クラスタ単位の先行スケルトンを `parseGfmAst` へ渡す際の最大文字数上限。 */
const MAX_SKELETON_CHARS = 100_000;
/** `TOP_LEVEL_IDLE` クラスタ遷移結果の LRU キャッシュ上限。 */
const MAX_IDLE_CLUSTER_CACHE = 2_048;
/** キャッシュ対象とする圧縮済みクラスタの最大文字数。 */
const MAX_CACHEABLE_CLUSTER_CHARS = 4_096;
/** 1 回の候補判定で先行クラスタ遷移に許容する `parseGfmAst` 呼び出し上限（超過時は安全側拒否）。 */
const MAX_CLUSTER_PARSES = 128;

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

const PROBE_TOKEN = "quiettableprobe";

type SkeletonKind = "idle" | "openContainer" | "openLeaf";
type LeafCloserKind = "backtick" | "tilde" | "html" | "any";

interface ClusterContextState {
  readonly kind: SkeletonKind;
  readonly skeleton: string;
  readonly leafCloser: LeafCloserKind;
}

const IDLE_STATE: ClusterContextState = {
  kind: "idle",
  skeleton: "",
  leafCloser: "any",
};

const idleClusterCache = new Map<string, ClusterContextState>();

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
 * 行頭 `0..3` 空白の直後に、`TOP_LEVEL_IDLE` から空行をまたいで状態を残し得る
 * CommonMark + GFM ブロック（HTML・フェンス・リスト・脚注定義）の開始文字があるかを判定する。
 */
function hasIdleClusterTrigger(
  reader: DocumentLineReader,
  startLine: number,
  endLine: number,
): boolean {
  for (let lineNum = startLine; lineNum <= endLine; lineNum++) {
    const text = reader.lineInfo(lineNum).text;
    let i = 0;
    let spaces = 0;
    while (i < text.length && text.charCodeAt(i) === 0x20 && spaces < 3) {
      i++;
      spaces++;
    }
    if (i >= text.length || isAsciiBlankCode(text.charCodeAt(i))) continue;

    const c = text.charCodeAt(i);
    if (c === 60 /* < */) return true;
    if (
      (c === 96 /* ` */ || c === 126 /* ~ */) &&
      text.charCodeAt(i + 1) === c &&
      text.charCodeAt(i + 2) === c
    ) {
      return true;
    }
    if (c === 45 /* - */ || c === 42 /* * */ || c === 43 /* + */) {
      if (i + 1 >= text.length || isAsciiBlankCode(text.charCodeAt(i + 1))) return true;
      continue;
    }
    if (c >= 48 && c <= 57) {
      let j = i;
      while (j < text.length && text.charCodeAt(j) >= 48 && text.charCodeAt(j) <= 57 && j - i < 9) {
        j++;
      }
      const delim = j < text.length ? text.charCodeAt(j) : -1;
      if (
        (delim === 46 /* . */ || delim === 41 /* ) */) &&
        (j + 1 >= text.length || isAsciiBlankCode(text.charCodeAt(j + 1)))
      ) {
        return true;
      }
      continue;
    }
    if (c === 91 /* [ */ && text.charCodeAt(i + 1) === 94 /* ^ */) return true;
  }
  return false;
}

/**
 * 1 行完結の閉じ済み HTML コメント（CommonMark §4.6 Condition 2: `0..3` 空白 + `<!--` + `-->`）か。
 * `TOP_LEVEL_IDLE` の単独 1 行クラスタであれば空行後に確実に `TOP_LEVEL_IDLE` へ戻る。
 */
function isSingleLineClosedHtmlComment(line: string): boolean {
  let i = 0;
  let spaces = 0;
  while (i < line.length && line.charCodeAt(i) === 0x20 && spaces < 3) {
    i++;
    spaces++;
  }
  if (
    i + 4 > line.length ||
    line.charCodeAt(i) !== 60 /* < */ ||
    line.charCodeAt(i + 1) !== 33 /* ! */ ||
    line.charCodeAt(i + 2) !== 45 /* - */ ||
    line.charCodeAt(i + 3) !== 45 /* - */
  ) {
    return false;
  }
  // CommonMark Condition 2 では `<!-->` / `<!--->` もその行で閉じる（`-->` が `i + 2` 以降にあれば完了）。
  return line.indexOf("-->", i + 2) !== -1;
}

/** 行が CommonMark §4.5 の開きフェンス行であれば `{ char, len }` を返す。 */
function parseOpeningFence(line: string): { char: number; len: number } | null {
  let i = 0;
  let spaces = 0;
  while (i < line.length && line.charCodeAt(i) === 0x20 && spaces < 3) {
    i++;
    spaces++;
  }
  if (i >= line.length) return null;
  const ch = line.charCodeAt(i);
  if (ch !== 96 /* ` */ && ch !== 126 /* ~ */) return null;
  let j = i;
  while (j < line.length && line.charCodeAt(j) === ch) j++;
  const len = j - i;
  if (len < 3) return null;
  if (ch === 96) {
    for (let k = j; k < line.length; k++) {
      if (line.charCodeAt(k) === 96) return null;
    }
  }
  return { char: ch, len };
}

/** 行が CommonMark §4.5 の閉じフェンス行（`0..3` 空白 + `minLen` 個以上の `fenceChar` + 空白のみ）か。 */
function isClosingFenceLine(line: string, fenceChar: number, minLen: number): boolean {
  let i = 0;
  let spaces = 0;
  while (i < line.length && line.charCodeAt(i) === 0x20 && spaces < 3) {
    i++;
    spaces++;
  }
  if (i >= line.length || line.charCodeAt(i) !== fenceChar) return false;
  let j = i;
  while (j < line.length && line.charCodeAt(j) === fenceChar) j++;
  if (j - i < minLen) return false;
  return isAsciiBlankRange(line, j, line.length);
}

/**
 * `TOP_LEVEL_IDLE` のクラスタが、先頭行の開きフェンスと末尾行の閉じフェンスだけで
 * 完全に閉じる単一のフェンスコードブロックであれば `true`（`parseGfmAst` 0 回でスキップ可）。
 */
function isSingleClosedFenceCluster(
  reader: DocumentLineReader,
  startLine: number,
  endLine: number,
): boolean {
  if (endLine <= startLine) return false;
  const open = parseOpeningFence(reader.lineInfo(startLine).text);
  if (!open) return false;
  if (!isClosingFenceLine(reader.lineInfo(endLine).text, open.char, open.len)) return false;
  for (let lineNum = startLine + 1; lineNum < endLine; lineNum++) {
    if (isClosingFenceLine(reader.lineInfo(lineNum).text, open.char, open.len)) {
      return false;
    }
  }
  return true;
}

/** ブロック構文の開始・終了に一切関与しない安全なプレーンテキスト部かを O(n) で判定する。 */
function isPlainTextNoBlockChars(line: string, startIndex: number): boolean {
  if (startIndex >= line.length) return false;
  const first = line.charCodeAt(startIndex);
  if (isAsciiBlankCode(first) || (first >= 48 && first <= 57)) return false;
  for (let i = startIndex; i < line.length; i++) {
    const c = line.charCodeAt(i);
    if (
      c === 33 || // !
      c === 35 || // #
      c === 42 || // *
      c === 43 || // +
      c === 45 || // -
      c === 47 || // /
      c === 58 || // :
      c === 60 || // <
      c === 61 || // =
      c === 62 || // >
      c === 63 || // ?
      c === 91 || // [
      c === 92 || // \
      c === 93 || // ]
      c === 95 || // _
      c === 96 || // `
      c === 124 || // |
      c === 126 // ~
    ) {
      return false;
    }
  }
  return true;
}

/** 圧縮可能な反復行の同型シグネチャを返す（圧縮不可なら `null`）。 */
function compactLineSignature(line: string): string | null {
  let spaces = 0;
  while (spaces < line.length && line.charCodeAt(spaces) === 0x20) spaces++;
  if (spaces >= line.length || line.charCodeAt(spaces) === 0x09) return null;

  // 1) 同一インデントの単純プレーンテキスト行（ブロック特殊文字なし）
  if (isPlainTextNoBlockChars(line, spaces)) {
    return `p:${spaces}`;
  }

  // 2) 同一インデント・同一マーカー・同一 contentCol の 1 行単純リスト項目（本文はプレーンテキスト）
  const ch = line.charCodeAt(spaces);
  if (ch === 45 /* - */ || ch === 42 /* * */ || ch === 43 /* + */) {
    let j = spaces + 1;
    let afterSpaces = 0;
    while (j < line.length && line.charCodeAt(j) === 0x20 && afterSpaces < 4) {
      j++;
      afterSpaces++;
    }
    if (afterSpaces >= 1 && isPlainTextNoBlockChars(line, j)) {
      return `l:${spaces}:${ch}:${j}`;
    }
  } else if (ch >= 48 && ch <= 57) {
    let j = spaces;
    while (j < line.length && line.charCodeAt(j) >= 48 && line.charCodeAt(j) <= 57 && j - spaces < 9) {
      j++;
    }
    const delim = j < line.length ? line.charCodeAt(j) : -1;
    if (delim === 46 /* . */ || delim === 41 /* ) */) {
      const isOne = j - spaces === 1 && line.charCodeAt(spaces) === 49 /* 1 */;
      let k = j + 1;
      let afterSpaces = 0;
      while (k < line.length && line.charCodeAt(k) === 0x20 && afterSpaces < 4) {
        k++;
        afterSpaces++;
      }
      if (afterSpaces >= 1 && isPlainTextNoBlockChars(line, k)) {
        return `o:${spaces}:${delim}:${isOne ? 1 : 0}:${k}`;
      }
    }
  }

  // 3) 単純な表データ行（0..3 空白・`|` を含む・区切り行でない・他ブロック特殊文字なし）
  if (spaces <= 3 && isGfmTableBodyRow(line) && !isPotentialGfmDelimiterLine(line)) {
    let hasPipe = false;
    for (let i = spaces; i < line.length; i++) {
      const c = line.charCodeAt(i);
      if (c === 124 /* | */) {
        hasPipe = true;
      } else if (
        c === 33 || // !
        c === 35 || // #
        c === 47 || // /
        c === 60 || // <
        c === 61 || // =
        c === 62 || // >
        c === 63 || // ?
        c === 91 || // [
        c === 92 || // \
        c === 93 || // ]
        c === 96 || // `
        c === 126 // ~
      ) {
        return null;
      }
    }
    if (hasPipe) return `t:${spaces}`;
  }

  return null;
}

/**
 * CommonMark + GFM のブロック状態遷移を変えずに、連続する同型反復行（3 行以上）を
 * 先頭と末尾の 2 行へ圧縮して文字列化する。上限文字数を超えたら `null` を返す。
 */
function compactClusterRange(
  reader: DocumentLineReader,
  startLine: number,
  endLine: number,
  maxChars: number,
): { text: string; lineCount: number } | null {
  const out: string[] = [];
  let totalChars = 0;
  let runSig: string | null = null;
  let runCount = 0;
  let runLastLine = "";

  const pushLine = (text: string): boolean => {
    totalChars += text.length + (out.length > 0 ? 1 : 0);
    if (totalChars > maxChars) return false;
    out.push(text);
    return true;
  };

  const flushRun = (): boolean => {
    if (runSig !== null && runCount >= 2) {
      if (!pushLine(runLastLine)) return false;
    }
    runSig = null;
    runCount = 0;
    runLastLine = "";
    return true;
  };

  for (let lineNum = startLine; lineNum <= endLine; lineNum++) {
    const text = reader.lineInfo(lineNum).text;
    const sig = compactLineSignature(text);
    if (sig !== null && sig === runSig) {
      runCount++;
      runLastLine = text;
      continue;
    }
    if (!flushRun()) return null;
    if (!pushLine(text)) return null;
    if (sig !== null) {
      runSig = sig;
      runCount = 1;
      runLastLine = text;
    }
  }
  if (!flushRun()) return null;

  return { text: out.join("\n"), lineCount: out.length };
}

/** `openLeaf`（未閉鎖フェンス / HTML Condition 1〜5）を閉じ得る行がクラスタに含まれるか。 */
function canClusterCloseLeaf(
  reader: DocumentLineReader,
  startLine: number,
  endLine: number,
  leafCloser: LeafCloserKind,
): boolean {
  if (leafCloser === "any") return true;
  for (let lineNum = startLine; lineNum <= endLine; lineNum++) {
    const text = reader.lineInfo(lineNum).text;
    if (leafCloser === "html") {
      if (text.includes(">")) return true;
    } else if (leafCloser === "backtick") {
      if (isClosingFenceLine(text, 96 /* ` */, 3)) return true;
    } else if (isClosingFenceLine(text, 126 /* ~ */, 3)) {
      return true;
    }
  }
  return false;
}

/** 開いたコンテナ内（インデント剥離後）でブロック開閉の引き金になり得る文字があるか。 */
function hasAnyIndentClusterTrigger(
  reader: DocumentLineReader,
  startLine: number,
  endLine: number,
): boolean {
  for (let lineNum = startLine; lineNum <= endLine; lineNum++) {
    const text = reader.lineInfo(lineNum).text;
    if (text.includes(">")) return true;
    let i = 0;
    while (i < text.length && isAsciiBlankCode(text.charCodeAt(i))) i++;
    if (i >= text.length) continue;

    const c = text.charCodeAt(i);
    if (c === 60 /* < */) return true;
    if (
      (c === 96 /* ` */ || c === 126 /* ~ */) &&
      text.charCodeAt(i + 1) === c &&
      text.charCodeAt(i + 2) === c
    ) {
      return true;
    }
    if (c === 45 /* - */ || c === 42 /* * */ || c === 43 /* + */) {
      if (i + 1 >= text.length || isAsciiBlankCode(text.charCodeAt(i + 1))) return true;
      continue;
    }
    if (c >= 48 && c <= 57) {
      let j = i;
      while (j < text.length && text.charCodeAt(j) >= 48 && text.charCodeAt(j) <= 57 && j - i < 9) {
        j++;
      }
      const delim = j < text.length ? text.charCodeAt(j) : -1;
      if (
        (delim === 46 /* . */ || delim === 41 /* ) */) &&
        (j + 1 >= text.length || isAsciiBlankCode(text.charCodeAt(j + 1)))
      ) {
        return true;
      }
      continue;
    }
    if (c === 91 /* [ */ && text.charCodeAt(i + 1) === 94 /* ^ */) return true;
  }
  return false;
}

function sliceFromNodeLineStart(text: string, offset: number | undefined): string {
  if (offset == null || offset <= 0 || offset > text.length) return text;
  const lineStart = text.lastIndexOf("\n", offset - 1) + 1;
  return lineStart > 0 ? text.slice(lineStart) : text;
}

function detectLeafCloser(nodeType: string | undefined, skeleton: string): LeafCloserKind {
  if (nodeType === "html") return "html";
  if (nodeType === "code") {
    let i = 0;
    let spaces = 0;
    while (i < skeleton.length && skeleton.charCodeAt(i) === 0x20 && spaces < 3) {
      i++;
      spaces++;
    }
    const ch = i < skeleton.length ? skeleton.charCodeAt(i) : -1;
    if (ch === 96 /* ` */) return "backtick";
    if (ch === 126 /* ~ */) return "tilde";
  }
  return "any";
}

/**
 * 本物の `parseGfmAst`（`remark-parse` + `remark-gfm` フル構成）に `text + "\n\n" + PROBE_TOKEN` を渡し、
 * 空行通過後のブロック状態（`TOP_LEVEL_IDLE` / `openContainer` / `openLeaf`）と最小スケルトンを返す。
 */
function evaluateClusterSkeleton(text: string): ClusterContextState {
  const probeOffset = text.length + 2;
  const tree = parseGfmAst(`${text}\n\n${PROBE_TOKEN}`);
  const children = tree.children;
  const last = children[children.length - 1];

  if (last?.type === "paragraph" && last.position?.start.offset === probeOffset) {
    const prev = children.length >= 2 ? children[children.length - 2] : undefined;
    if (prev?.type === "list" || prev?.type === "footnoteDefinition") {
      return {
        kind: "openContainer",
        skeleton: sliceFromNodeLineStart(text, prev.position?.start.offset),
        leafCloser: "any",
      };
    }
    return IDLE_STATE;
  }

  const trimmed = sliceFromNodeLineStart(text, last?.position?.start.offset);
  return {
    kind: "openLeaf",
    skeleton: trimmed,
    leafCloser: detectLeafCloser(last?.type, trimmed),
  };
}

function evaluateIdleClusterCached(compactText: string): ClusterContextState {
  if (compactText.length <= MAX_CACHEABLE_CLUSTER_CHARS) {
    const cached = idleClusterCache.get(compactText);
    if (cached !== undefined) {
      idleClusterCache.delete(compactText);
      idleClusterCache.set(compactText, cached);
      return cached;
    }
  }
  const result = evaluateClusterSkeleton(compactText);
  if (compactText.length <= MAX_CACHEABLE_CLUSTER_CHARS) {
    if (idleClusterCache.size >= MAX_IDLE_CLUSTER_CACHE) {
      const oldest = idleClusterCache.keys().next().value;
      if (oldest !== undefined) idleClusterCache.delete(oldest);
    }
    idleClusterCache.set(compactText, result);
  }
  return result;
}

/**
 * 候補クラスタ `blockStartLine` の直前までの空行区切りクラスタ列を順に処理し、
 * `TOP_LEVEL_IDLE` リセット＋安全圧縮＋本物の `parseGfmAst` で有効な先行スケルトンを返す。
 * 安全上限を超えた場合は `null`（安全側拒否）を返す。
 */
function resolveActiveSkeletonBeforeBlock(
  reader: DocumentLineReader,
  blockStartLine: number,
): string | null {
  if (blockStartLine <= 1) return "";

  let state: ClusterContextState = IDLE_STATE;
  let parseCount = 0;
  let lineNum = 1;

  while (lineNum < blockStartLine) {
    if (isAsciiBlankLine(reader.lineInfo(lineNum).text)) {
      lineNum++;
      continue;
    }
    const cStart = lineNum;
    let cEnd = lineNum;
    while (cEnd + 1 < blockStartLine && !isAsciiBlankLine(reader.lineInfo(cEnd + 1).text)) {
      cEnd++;
    }
    lineNum = cEnd + 1;

    if (state.kind === "openContainer") {
      const firstText = reader.lineInfo(cStart).text;
      const firstIndent = leadingIndent(firstText);
      if (firstIndent.cols === 0) {
        // 空行後の列 0 行は先行する list / footnoteDefinition を必ず閉じる。
        state = IDLE_STATE;
      } else {
        let clusterText: string;
        if (!hasAnyIndentClusterTrigger(reader, cStart, cEnd)) {
          let allGeFirstIndent = true;
          for (let n = cStart + 1; n <= cEnd; n++) {
            if (leadingIndent(reader.lineInfo(n).text).cols < firstIndent.cols) {
              allGeFirstIndent = false;
              break;
            }
          }
          if (allGeFirstIndent) {
            const placeholder = `${firstText.slice(0, firstIndent.index)}x`;
            if (state.skeleton.endsWith(`\n\n${placeholder}`)) continue;
            clusterText = placeholder;
          } else {
            const compacted = compactClusterRange(reader, cStart, cEnd, MAX_SKELETON_CHARS);
            if (!compacted) return null;
            clusterText = compacted.text;
          }
        } else {
          const compacted = compactClusterRange(reader, cStart, cEnd, MAX_SKELETON_CHARS);
          if (!compacted) return null;
          clusterText = compacted.text;
        }

        const combined = `${state.skeleton}\n\n${clusterText}`;
        if (combined.length > MAX_SKELETON_CHARS) return null;
        if (++parseCount > MAX_CLUSTER_PARSES) return null;
        state = evaluateClusterSkeleton(combined);
        continue;
      }
    }

    if (state.kind === "openLeaf") {
      if (!canClusterCloseLeaf(reader, cStart, cEnd, state.leafCloser)) continue;
      const compacted = compactClusterRange(reader, cStart, cEnd, MAX_SKELETON_CHARS);
      if (!compacted) return null;
      const combined = `${state.skeleton}\n\n${compacted.text}`;
      if (combined.length > MAX_SKELETON_CHARS) return null;
      if (++parseCount > MAX_CLUSTER_PARSES) return null;
      state = evaluateClusterSkeleton(combined);
      continue;
    }

    // `TOP_LEVEL_IDLE` からの遷移
    if (cStart === cEnd && isSingleLineClosedHtmlComment(reader.lineInfo(cStart).text)) {
      continue;
    }
    if (!hasIdleClusterTrigger(reader, cStart, cEnd)) {
      continue;
    }
    if (isSingleClosedFenceCluster(reader, cStart, cEnd)) {
      continue;
    }

    const compacted = compactClusterRange(reader, cStart, cEnd, MAX_SKELETON_CHARS);
    if (!compacted) return null;
    const isCachedHit =
      compacted.text.length <= MAX_CACHEABLE_CLUSTER_CHARS &&
      idleClusterCache.has(compacted.text);
    if (!isCachedHit && ++parseCount > MAX_CLUSTER_PARSES) return null;
    state = evaluateIdleClusterCached(compacted.text);
  }

  if (state.kind === "openContainer") {
    const targetFirstCols = leadingIndent(reader.lineInfo(blockStartLine).text).cols;
    if (targetFirstCols === 0) return "";
  }
  return state.skeleton;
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

function countNewlines(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10 /* \n */) count++;
  }
  return count;
}

/**
 * 先行スケルトン（存在する場合）と候補クラスタの `[blockStartLine .. headerLine + 1]` を
 * 本物の `parseGfmAst`（`remark-parse` + `remark-gfm` フル構成）1 回で検証し、
 * `headerLine`・`headerLine + 1` がトップレベル GFM 表のヘッダー＋区切り行であれば列数を返す。
 */
function verifyTopLevelTableHead(
  reader: DocumentLineReader,
  activeSkeleton: string,
  blockStartLine: number,
  headerLine: number,
): number | null {
  let prefixText = "";
  let prefixLinesCount = 0;

  if (headerLine > blockStartLine) {
    if (headerLine - blockStartLine <= MAX_PREFIX_LINES) {
      const lines: string[] = [];
      let chars = 0;
      for (let n = blockStartLine; n < headerLine; n++) {
        const line = reader.lineInfo(n).text;
        chars += line.length + 1;
        if (chars > MAX_SKELETON_CHARS) return null;
        lines.push(line);
      }
      prefixText = lines.join("\n");
      prefixLinesCount = lines.length;
    } else {
      const compacted = compactClusterRange(reader, blockStartLine, headerLine - 1, MAX_SKELETON_CHARS);
      if (!compacted) return null;
      prefixText = compacted.text;
      prefixLinesCount = compacted.lineCount;
    }
  }

  const headPair = `${reader.lineInfo(headerLine).text}\n${reader.lineInfo(headerLine + 1).text}`;
  const candidateSlice = prefixLinesCount > 0 ? `${prefixText}\n${headPair}` : headPair;
  const fullSlice = activeSkeleton ? `${activeSkeleton}\n\n${candidateSlice}` : candidateSlice;
  if (fullSlice.length > MAX_SKELETON_CHARS + headPair.length + 4) return null;

  const skeletonOffsetLines = activeSkeleton ? countNewlines(activeSkeleton) + 2 : 0;
  const expectedStartLine = skeletonOffsetLines + prefixLinesCount + 1;
  const expectedEndLine = expectedStartLine + 1;

  const tree = parseGfmAst(fullSlice);
  const last = tree.children[tree.children.length - 1];
  if (!last || last.type !== "table" || last.children.length !== 1) return null;

  if (
    last.position?.start.line !== expectedStartLine ||
    last.position?.end.line !== expectedEndLine
  ) {
    return null;
  }

  const rawStart = last.position.start.offset;
  const rawEnd = last.position.end.offset;
  if (rawStart == null || rawEnd == null || rawStart < 0 || rawEnd > fullSlice.length) return null;

  const lineStart = rawStart === 0 ? 0 : fullSlice.lastIndexOf("\n", rawStart - 1) + 1;
  if (!isLeadingTableIndent(fullSlice, lineStart, rawStart)) return null;
  if (!isAsciiBlankRange(fullSlice, rawEnd, fullSlice.length)) return null;

  const colCount = last.children[0]?.children.length ?? 0;
  return colCount > 0 ? colCount : null;
}

/**
 * `DocumentLineReader` 上の指定位置を含む、整形対象上限内のトップレベル GFM 表の正確な範囲を返す。
 *
 * - 行ループ内で `parseGfmAst` を一切呼ばず、`MAX_CELLS` 超過時は即座に打ち切る。
 * - 空行をまたぐ先行文脈は手書き状態機械や `table` 無効パーサを使わず、
 *   空行クラスタ単位の `TOP_LEVEL_IDLE` リセット＋同型圧縮＋本物の `parseGfmAst` で検証する。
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
  //    見つかった 1 件だけ先行スケルトン＋候補先頭を本物の `parseGfmAst` で厳密検証する。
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
            const activeSkeleton = resolveActiveSkeletonBeforeBlock(reader, blockStartLine);
            if (activeSkeleton === null) return undefined;
            const verifiedCols = verifyTopLevelTableHead(
              reader,
              activeSkeleton,
              blockStartLine,
              lineNum,
            );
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
