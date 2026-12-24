/**
 * Front Matter の境界検出と差し替え（YAML パーサに依存しない純粋な文字列操作）。
 *
 * `frontmatter.ts` から切り出しているのは、`yaml` パッケージを
 * Front Matter を持たない文書の起動経路へ載せないため。
 */

export const KNOWN_FIELDS = ["title", "tags", "status", "created"] as const;
export type KnownField = (typeof KNOWN_FIELDS)[number];

export interface FrontmatterSlice {
  /** Front Matter がある場合、フェンスの内側の YAML。 */
  raw: string | null;
  /** 本文（Front Matter を除いた Markdown）。 */
  body: string;
  /** 本文が全文のどこから始まるか。 */
  bodyOffset: number;
}

export interface FrontmatterFields {
  title?: string;
  tags?: string[];
  status?: string;
  created?: string;
}

export interface ParsedFrontmatter {
  fields: FrontmatterFields;
  /** 既知キーを含む、全キーの数。summary の `N fields` に使う。 */
  fieldCount: number;
  /** parse に失敗した場合のメッセージ。null なら valid。 */
  error: string | null;
}

const FENCE = /^---[ \t]*\r?\n/;

/**
 * Front Matter を検出する。
 *
 * 1 行目が厳密に `---` の場合だけ開始とみなす（§2）。
 * 終端は `---` または `...`。
 */
export function detectFrontmatter(text: string): FrontmatterSlice {
  if (!FENCE.test(text)) {
    return { raw: null, body: text, bodyOffset: 0 };
  }

  const firstBreak = text.indexOf("\n");
  const start = firstBreak + 1;
  let cursor = start;

  // 本文全体を split("\n") せず、閉じフェンスが見つかるまで改行位置だけを辿る。
  while (cursor <= text.length) {
    const nextBreak = text.indexOf("\n", cursor);
    const lineEnd = nextBreak === -1 ? text.length : nextBreak;
    const rawEnd = lineEnd > cursor && text.charCodeAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd;
    const len = rawEnd - cursor;
    if (
      len === 3 &&
      ((text.charCodeAt(cursor) === 45 &&
        text.charCodeAt(cursor + 1) === 45 &&
        text.charCodeAt(cursor + 2) === 45) ||
        (text.charCodeAt(cursor) === 46 &&
          text.charCodeAt(cursor + 1) === 46 &&
          text.charCodeAt(cursor + 2) === 46))
    ) {
      let rawSliceEnd = cursor > start ? cursor - 1 : start;
      if (rawSliceEnd > start && text.charCodeAt(rawSliceEnd - 1) === 13) rawSliceEnd--;
      const raw = cursor === start ? "" : text.slice(start, rawSliceEnd);
      const bodyOffset = nextBreak === -1 ? text.length + 1 : nextBreak + 1;
      return {
        raw,
        body: text.slice(Math.min(bodyOffset, text.length)),
        bodyOffset,
      };
    }
    if (nextBreak === -1) break;
    cursor = nextBreak + 1;
  }

  // 閉じフェンスがない。Front Matter とみなさず、全体を本文として扱う。
  return { raw: null, body: text, bodyOffset: 0 };
}

/**
 * Editor の外に持つ前置き（Front Matter と閉じフェンスの改行）と、Editor に出す本文に分ける。
 * 閉じフェンスで文書が終わっていても、前置きは改行で終える。前置きと本文をつなぐだけで、
 * 最初に書いた本文が閉じフェンスの行に続かない（`---a` になって Front Matter ごと消えない。#128 #129）。
 * 書かないうちは文書を替えないので、開いた原文はそのまま残る。
 */
export function splitFrontmatter(text: string): { prefix: string; body: string } {
  const { bodyOffset } = detectFrontmatter(text);
  if (bodyOffset <= text.length) return { prefix: text.slice(0, bodyOffset), body: text.slice(bodyOffset) };
  return { prefix: text + (/^---[ \t]*\r\n/.test(text) ? "\r\n" : "\n"), body: "" };
}

/**
 * 前置きと本文をつないだ全文。今の文書がすでに同じ前置きと本文に分かれるなら、今の文書を返す
 * （閉じフェンスで終わる版を戻したときに、補う改行で版の内容を替えない）。
 */
export function joinFrontmatter(prefix: string, body: string, current: string | undefined): string {
  if (current != null && body === "") {
    const now = splitFrontmatter(current);
    if (now.prefix === prefix && now.body === "") return current;
  }
  return prefix + body;
}
