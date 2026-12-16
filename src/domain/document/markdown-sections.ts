/**
 * Markdown 本文を、単一パス描画と意味が一致する独立セクションへ分割する純粋ロジック。
 *
 * `edit-performance.ts` から分離しているのは、初期バンドル（App.tsx）へ
 * セクション分割ロジックを含めず、Preview / TOC の遅延チャンク側だけで読み込むため。
 */

/** 見出しが無い長文で空白行分割を検討し始めるセクション行数。 */
const MAX_SECTION_LINES = 120;

export interface MarkdownSection {
  /** セクション本文。 */
  text: string;
  /** 文書本文先頭からの 1 始まり行番号。 */
  startLine: number;
  /** 文書本文先頭からの文字オフセット。 */
  startOffset: number;
}

/** GFM 脚注（`[^1]` / `[^1]:`）は文書全体を参照しうるため分割対象外にする。 */
const FOOTNOTE_SYNTAX = /\[\^/;
/** CommonMark §4.7 のリンク参照ラベル長上限（999 文字）＋改行・エスケープ余裕。 */
const MAX_LINK_LABEL_SCAN = 1024;

/**
 * 位置 `pos`（`[` の位置）から CommonMark リンク参照定義（`[label]:`）が始まりうるかを
 * バックスラッシュエスケープ（`\]`, `\\`）と複数行ラベルを含めて線形走査で保守的に判定する。
 */
function startsLinkRefDef(text: string, pos: number): boolean {
  if (pos >= text.length || text.charCodeAt(pos) !== 91 /* [ */) return false;
  const limit = Math.min(text.length, pos + 1 + MAX_LINK_LABEL_SCAN);
  let i = pos + 1;
  let hasNonSpace = false;
  let sawNewline = false;

  while (i < limit) {
    const c = text.charCodeAt(i);
    if (c === 92 /* \ */) {
      // エスケープされた文字（`\]`, `\\`, `\[` 等）は 2 文字まとめて進める。
      hasNonSpace = true;
      sawNewline = false;
      i += 2;
      continue;
    }
    if (c === 91 /* [ */) {
      // エスケープされていない `[` はリンクラベルに含められない（CommonMark §4.7）。
      return false;
    }
    if (c === 93 /* ] */) {
      return hasNonSpace && i + 1 < text.length && text.charCodeAt(i + 1) === 58 /* : */;
    }
    if (c === 10 /* \n */) {
      // 空行でリンクラベルは途切れる。
      if (sawNewline) return false;
      sawNewline = true;
      i++;
      continue;
    }
    if (c !== 32 && c !== 9 && c !== 13) {
      hasNonSpace = true;
      sawNewline = false;
    }
    i++;
  }
  return false;
}

/** 0〜3 個の半角空白を読み飛ばした開始位置を返す。4 個以上またはタブなら -1。 */
function skipIndent3(text: string, start: number, end: number): number {
  let i = start;
  let spaces = 0;
  while (i < end && text.charCodeAt(i) === 32 && spaces < 3) {
    i++;
    spaces++;
  }
  if (i < end && (text.charCodeAt(i) === 32 || text.charCodeAt(i) === 9)) return -1;
  return i;
}

/** 行頭から空白・引用（`>`）・リストマーカーを読み飛ばした内側コンテンツの開始位置を返す。 */
function skipContainerPrefixes(text: string, start: number, end: number): number {
  let i = start;
  while (i < end) {
    while (i < end && (text.charCodeAt(i) === 32 || text.charCodeAt(i) === 9)) i++;
    if (i >= end) break;
    const ch = text.charCodeAt(i);
    if (ch === 62 /* > */) {
      i++;
      if (i < end && text.charCodeAt(i) === 32) i++;
      continue;
    }
    if ((ch === 45 || ch === 42 || ch === 43) && i + 1 < end) {
      const next = text.charCodeAt(i + 1);
      if (next === 32 || next === 9) {
        i += 2;
        continue;
      }
    }
    if (ch >= 48 && ch <= 57) {
      let j = i;
      while (j < end && text.charCodeAt(j) >= 48 && text.charCodeAt(j) <= 57 && j - i < 9) j++;
      if (
        j + 1 < end &&
        (text.charCodeAt(j) === 46 || text.charCodeAt(j) === 41) &&
        (text.charCodeAt(j + 1) === 32 || text.charCodeAt(j + 1) === 9)
      ) {
        i = j + 2;
        continue;
      }
    }
    break;
  }
  return i;
}

/**
 * 位置 `pos` から CommonMark HTML ブロック（type 1〜7）の開始形が始まるか。
 *
 * `<https://...>` や `<user@example.com>` の autolink はタグ名の直後に `:` / `@` が来るため除外する。
 */
function startsHtmlBlock(text: string, pos: number, end: number): boolean {
  if (pos >= end || text.charCodeAt(pos) !== 60 /* < */) return false;
  if (pos + 1 >= end) return false;
  const second = text.charCodeAt(pos + 1);
  // <!-- / <? / <!DOCTYPE / <![CDATA[
  if (second === 33 /* ! */ || second === 63 /* ? */) return true;
  // <tag ...> / </tag>
  let i = second === 47 /* / */ ? pos + 2 : pos + 1;
  if (i >= end) return false;
  const first = text.charCodeAt(i);
  if (!((first >= 65 && first <= 90) || (first >= 97 && first <= 122))) return false;
  i++;
  while (i < end) {
    const c = text.charCodeAt(i);
    if (
      (c >= 65 && c <= 90) ||
      (c >= 97 && c <= 122) ||
      (c >= 48 && c <= 57) ||
      c === 45 /* - */
    ) {
      i++;
      continue;
    }
    return c === 32 || c === 9 || c === 47 /* / */ || c === 62 /* > */;
  }
  return true;
}

/** 位置 `pos` からコードフェンス（3 連続以上の `` ` `` または `~`）が始まるか。 */
function startsFenceRun(text: string, pos: number, end: number): boolean {
  if (pos + 2 >= end) return false;
  const ch = text.charCodeAt(pos);
  if (ch !== 96 && ch !== 126) return false;
  return text.charCodeAt(pos + 1) === ch && text.charCodeAt(pos + 2) === ch;
}

/** 行 `[start, end)` が列 0 のトップレベルコードフェンス開きなら `{ char, len }`、そうでなければ null。 */
function detectColumn0FenceOpen(
  text: string,
  start: number,
  end: number,
): { char: 96 | 126; len: number } | null {
  if (start >= end) return null;
  const ch = text.charCodeAt(start);
  if (ch !== 96 && ch !== 126) return null;
  let i = start;
  while (i < end && text.charCodeAt(i) === ch) i++;
  const len = i - start;
  if (len < 3) return null;
  // バッククォートフェンスの info string にバッククォートは含められない（CommonMark §4.5）。
  if (ch === 96) {
    for (let j = i; j < end; j++) {
      if (text.charCodeAt(j) === 96) return null;
    }
  }
  return { char: ch, len };
}

/** 行 `[start, end)` が指定フェンスの閉じ行かどうか。 */
function isFenceClose(
  text: string,
  start: number,
  end: number,
  fenceChar: 96 | 126,
  fenceLen: number,
): boolean {
  const pos = skipIndent3(text, start, end);
  if (pos === -1 || pos >= end) return false;
  let i = pos;
  while (i < end && text.charCodeAt(i) === fenceChar) i++;
  if (i - pos < fenceLen) return false;
  while (i < end) {
    const c = text.charCodeAt(i);
    if (c !== 32 && c !== 9) return false;
    i++;
  }
  return true;
}

/** 行 `[start, end)` が空白文字のみで構成されているか。 */
function isBlankLine(text: string, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    const c = text.charCodeAt(i);
    if (c !== 32 && c !== 9) return false;
  }
  return true;
}

/** 行 `[start, end)` が列 0 のトップレベル ATX 見出し（`# ` 〜 `###### `）か。 */
function isTopLevelAtxHeading(text: string, start: number, end: number): boolean {
  if (start >= end || text.charCodeAt(start) !== 35 /* # */) return false;
  let i = start;
  while (i < end && text.charCodeAt(i) === 35 && i - start < 7) i++;
  const hashes = i - start;
  if (hashes < 1 || hashes > 6) return false;
  if (i === end) return true;
  const next = text.charCodeAt(i);
  return next === 32 || next === 9;
}

/**
 * 空行の直後に来る列 0 の行として、前のブロック（リスト・引用・表・インデントコード等）を
 * 継続しない安全な分割開始行かどうかを判定する。
 */
function isSafeBlankSplitStart(text: string, start: number, end: number): boolean {
  if (start >= end) return false;
  const first = text.charCodeAt(start);
  if (
    first === 32 || // ' '
    first === 9 || // '\t'
    first === 45 || // '-'
    first === 42 || // '*'
    first === 43 || // '+'
    first === 62 || // '>'
    first === 60 || // '<'
    first === 124 // '|'
  ) {
    return false;
  }
  // 番号付きリスト（`1. ` / `1) `）も継続しうるため分割しない。
  if (first >= 48 && first <= 57) {
    let i = start;
    while (i < end && text.charCodeAt(i) >= 48 && text.charCodeAt(i) <= 57 && i - start < 10) i++;
    if (i < end && (text.charCodeAt(i) === 46 || text.charCodeAt(i) === 41)) return false;
  }
  return true;
}

/**
 * Markdown 本文を、単一パスで描画した結果と意味が一致する独立セクションへ分割する。
 *
 * リンク参照定義（引用・リスト内含む）・脚注・HTML ブロック・インデント/コンテナ内の
 * フェンスなど、分割境界でフェンス開閉や参照解決の意味が変わりうる文書は安全に単一セクションへフォールバックする。
 */
export function splitMarkdownSections(body: string): MarkdownSection[] {
  if (body.length === 0 || FOOTNOTE_SYNTAX.test(body)) {
    return [{ text: body, startLine: 1, startOffset: 0 }];
  }

  const sections: MarkdownSection[] = [];
  let fenceChar: 0 | 96 | 126 = 0;
  let fenceLen = 0;
  let sectionStartOffset = 0;
  let sectionStartLine = 1;
  let sectionLines = 0;
  let sectionHasContent = false;
  let prevLineBlank = true;
  let lineNumber = 1;
  let cursor = 0;

  while (cursor < body.length) {
    const nl = body.indexOf("\n", cursor);
    const lineEnd = nl === -1 ? body.length : nl;
    const contentEnd =
      lineEnd > cursor && body.charCodeAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd;
    const nextCursor = nl === -1 ? body.length : nl + 1;

    if (fenceChar !== 0) {
      if (isFenceClose(body, cursor, contentEnd, fenceChar, fenceLen)) {
        fenceChar = 0;
        fenceLen = 0;
      }
      sectionHasContent = true;
      prevLineBlank = false;
    } else {
      const blank = isBlankLine(body, cursor, contentEnd);
      if (!blank) {
        const innerStart = skipContainerPrefixes(body, cursor, contentEnd);
        // リンク参照定義（引用・リスト内・エスケープ `\]`・複数行ラベル含む）は文書全体から
        // 参照されうるため、全文解析へフォールバックする。
        if (startsLinkRefDef(body, innerStart)) {
          return [{ text: body, startLine: 1, startOffset: 0 }];
        }
        // HTML ブロックは内部のフェンス・見出し解釈を抑止するため全文解析へフォールバックする。
        if (startsHtmlBlock(body, innerStart, contentEnd)) {
          return [{ text: body, startLine: 1, startOffset: 0 }];
        }
        // 列 0 以外のフェンス（インデント・リスト内・引用内）はコンテナ境界で開閉対応が
        // ずれうるため、全文解析へフォールバックする。
        if (innerStart > cursor && startsFenceRun(body, innerStart, contentEnd)) {
          return [{ text: body, startLine: 1, startOffset: 0 }];
        }
      }

      const shouldSplit =
        sectionHasContent &&
        cursor > sectionStartOffset &&
        !blank &&
        (isTopLevelAtxHeading(body, cursor, contentEnd) ||
          (sectionLines >= MAX_SECTION_LINES &&
            prevLineBlank &&
            isSafeBlankSplitStart(body, cursor, contentEnd)));

      if (shouldSplit) {
        sections.push({
          text: body.slice(sectionStartOffset, cursor),
          startLine: sectionStartLine,
          startOffset: sectionStartOffset,
        });
        sectionStartOffset = cursor;
        sectionStartLine = lineNumber;
        sectionLines = 0;
        sectionHasContent = false;
      }

      if (!blank) {
        sectionHasContent = true;
        const opened = detectColumn0FenceOpen(body, cursor, contentEnd);
        if (opened) {
          fenceChar = opened.char;
          fenceLen = opened.len;
        }
      }
      prevLineBlank = blank;
    }

    sectionLines++;
    lineNumber++;
    cursor = nextCursor;
  }

  sections.push({
    text: body.slice(sectionStartOffset),
    startLine: sectionStartLine,
    startOffset: sectionStartOffset,
  });

  return sections;
}
