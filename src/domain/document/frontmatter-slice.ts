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
  const lines = text.slice(firstBreak + 1).split("\n");

  let consumed = firstBreak + 1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const trimmed = line.replace(/\r$/, "");
    if (trimmed === "---" || trimmed === "...") {
      const raw = lines.slice(0, i).join("\n").replace(/\r$/, "");
      const bodyOffset = consumed + line.length + 1;
      return {
        raw,
        body: text.slice(Math.min(bodyOffset, text.length)),
        bodyOffset,
      };
    }
    consumed += line.length + 1;
  }

  // 閉じフェンスがない。Front Matter とみなさず、全体を本文として扱う。
  return { raw: null, body: text, bodyOffset: 0 };
}

/** Front Matter を差し替えた全文を返す。本文には触れない。 */
export function replaceFrontmatter(text: string, nextRaw: string): string {
  const slice = detectFrontmatter(text);
  if (slice.raw == null) {
    return `---\n${nextRaw}\n---\n\n${text}`;
  }
  return `---\n${nextRaw}\n---\n${text.slice(slice.bodyOffset)}`;
}

/** Front Matter を持たない文書へ Metadata を追加する（U-018 の `Add metadata`）。 */
export function addFrontmatter(text: string): string {
  const slice = detectFrontmatter(text);
  if (slice.raw != null) return text;
  const today = new Date().toISOString().slice(0, 10);
  return `---\ntags: []\nstatus: draft\ncreated: ${today}\n---\n\n${text}`;
}
