/**
 * Markdown 見出し抽出（TOC 用）。
 *
 * `markdown.ts`（HTML 描画・シンタックスハイライト）から分離しているのは、
 * TOC を開くだけで `rehype-highlight` / `highlight.js` を読み込まないため。
 */

import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import { visit } from "unist-util-visit";
import { toString as mdastToString } from "mdast-util-to-string";
import type { Root as MdastRoot } from "mdast";
import { splitMarkdownSections } from "./markdown-sections";
import type { Heading } from "./types";

export { HEADING_ID_PREFIX, type Heading } from "./types";

export interface Slugger {
  (text: string): string;
  has(id: string): boolean;
  clone(): Slugger;
}

function createSlugger(initial?: Map<string, number>): Slugger {
  const seen = new Map<string, number>(initial);
  const fn = ((text: string): string => {
    const base =
      text
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s-]/gu, "")
        .trim()
        .replace(/\s+/g, "-") || "section";
    let count = seen.get(base) ?? 0;
    let id = base;
    while (seen.has(id)) id = `${base}-${++count}`;
    seen.set(base, count);
    seen.set(id, 0);
    return id;
  }) as Slugger;
  fn.has = (id: string) => seen.has(id);
  fn.clone = () => createSlugger(seen);
  return fn;
}

/** 見出しテキストから id を作る。重複時は連番を足す（既存の id とも衝突させない）。 */
export function slugger(): Slugger {
  return createSlugger();
}

interface RawHeading {
  level: Heading["level"];
  text: string;
  localOffset: number;
}

const MAX_HEADING_CACHE = 512;
const MAX_CACHEABLE_SECTION_LENGTH = 60_000;
const MAX_DOC_HEADING_CACHE = 4096;
const MAX_DOC_HEADING_CHARS = 4_000_000;
const sectionHeadingCache = new Map<string, RawHeading[]>();
let lastDocumentHeadings = new Map<string, RawHeading[]>();

let headingParseCount = 0;
let headingCacheHitCount = 0;

let cachedHeadingParser: ReturnType<typeof createHeadingParser> | null = null;
function createHeadingParser() {
  return unified().use(remarkParse).use(remarkGfm).freeze();
}
function getHeadingParser() {
  return (cachedHeadingParser ??= createHeadingParser());
}

/** `renderMarkdown` と同じ `remark-parse` + `remark-gfm` で mdast を返す（軽量 AST 解析向け）。 */
export function parseGfmAst(text: string): MdastRoot {
  return getHeadingParser().parse(text);
}

const DISABLED_FOR_BLOCK_CONTEXT = [
  "table",
  "attention",
  "autolink",
  "characterEscape",
  "characterReference",
  "codeText",
  "hardBreakEscape",
  "htmlText",
  "labelEnd",
  "labelStartImage",
  "labelStartLink",
  "gfmAutolinkLiteral",
  "gfmStrikethrough",
  "gfmTaskListItemCheck",
  "gfmFootnoteCall",
  "gfmPotentialFootnoteCall",
];

let cachedBlockParser: ReturnType<typeof createBlockParser> | null = null;
function createBlockParser() {
  return unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(function disableTableAndInline() {
      const data = this.data() as { micromarkExtensions?: Array<Record<string, unknown>> };
      const list = (data.micromarkExtensions ??= []);
      list.push({ disable: { null: DISABLED_FOR_BLOCK_CONTEXT } });
    })
    .freeze();
}

/**
 * CommonMark + GFM 脚注のブロック構造だけを解析する（テーブル拡張・インライン解析は無効）。
 * 空行をまたぐ上位ブロック（フェンス・HTML ブロック・リスト・脚注定義）の厳密判定に使う。
 */
export function parseBlockAst(text: string): MdastRoot {
  return (cachedBlockParser ??= createBlockParser()).parse(text);
}

function parseSectionHeadings(
  text: string,
  nextDocHeadings: Map<string, RawHeading[]>,
  scanExceedsLru: boolean,
): RawHeading[] {
  const fromDoc = nextDocHeadings.get(text) ?? lastDocumentHeadings.get(text);
  if (fromDoc) {
    headingCacheHitCount++;
    return fromDoc;
  }

  const cached = sectionHeadingCache.get(text);
  if (cached) {
    headingCacheHitCount++;
    // LRU 更新
    sectionHeadingCache.delete(text);
    sectionHeadingCache.set(text, cached);
    return cached;
  }

  headingParseCount++;
  const tree = getHeadingParser().parse(text) as MdastRoot;
  const raw: RawHeading[] = [];
  visit(tree, "heading", (node) => {
    const headingText = mdastToString(node).trim();
    if (!headingText) return;
    raw.push({
      level: node.depth,
      text: headingText,
      localOffset: node.position?.start.offset ?? 0,
    });
  });

  if (
    text.length <= MAX_CACHEABLE_SECTION_LENGTH &&
    (!scanExceedsLru || sectionHeadingCache.size < MAX_HEADING_CACHE)
  ) {
    if (sectionHeadingCache.size >= MAX_HEADING_CACHE) {
      const oldest = sectionHeadingCache.keys().next().value;
      if (oldest !== undefined) sectionHeadingCache.delete(oldest);
    }
    sectionHeadingCache.set(text, raw);
  }
  return raw;
}

/** テスト・回帰ガード用: 見出し抽出のパース回数・キャッシュヒット数を取得する。 */
export function getHeadingsRenderStats(): { parses: number; cacheHits: number } {
  return { parses: headingParseCount, cacheHits: headingCacheHitCount };
}

/** テスト・回帰ガード用: 見出しキャッシュと統計を初期化する。 */
export function resetHeadingsCache(): void {
  sectionHeadingCache.clear();
  lastDocumentHeadings.clear();
  headingParseCount = 0;
  headingCacheHitCount = 0;
}

/** 見出しを AST から拾う。TOC はこれを使う。セクション単位でキャッシュする。 */
export function extractHeadings(body: string): Heading[] {
  const sections = splitMarkdownSections(body);
  const slug = slugger();
  const headings: Heading[] = [];
  const nextDocHeadings = new Map<string, RawHeading[]>();
  let nextDocChars = 0;
  const scanExceedsLru = sections.length > MAX_HEADING_CACHE;

  for (const section of sections) {
    const raw = parseSectionHeadings(section.text, nextDocHeadings, scanExceedsLru);
    if (
      section.text.length <= MAX_CACHEABLE_SECTION_LENGTH &&
      !nextDocHeadings.has(section.text) &&
      nextDocHeadings.size < MAX_DOC_HEADING_CACHE &&
      nextDocChars + section.text.length <= MAX_DOC_HEADING_CHARS
    ) {
      nextDocHeadings.set(section.text, raw);
      nextDocChars += section.text.length;
    }
    for (const item of raw) {
      headings.push({
        level: item.level,
        text: item.text,
        id: slug(item.text),
        offset: section.startOffset + item.localOffset,
      });
    }
  }

  lastDocumentHeadings = nextDocHeadings;
  return headings;
}

/**
 * 同じ AST から目次と Preview の移動先を作る。画像の代替テキストも一致させる。
 * Preview 用に、見出しノードへ id（hProperties）を書き込む。
 */
export function collectHeadings(tree: MdastRoot, slug: Slugger = slugger()): Heading[] {
  const headings: Heading[] = [];

  visit(tree, "heading", (node) => {
    const text = mdastToString(node).trim();
    if (!text) return;
    const id = slug(text);
    node.data = { ...node.data, hProperties: { ...node.data?.hProperties, id } };
    headings.push({
      level: node.depth,
      text,
      id,
      offset: node.position?.start.offset ?? 0,
    });
  });

  return headings;
}
