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
import type { Heading } from "./types";

export { HEADING_ID_PREFIX, type Heading } from "./types";

/** 見出しテキストから id を作る。重複時は連番を足す（既存の id とも衝突させない）。 */
export function slugger(): (text: string) => string {
  const seen = new Map<string, number>();
  return (text: string): string => {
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
  };
}

/** 見出しを AST から拾う。TOC はこれを使う。 */
export function extractHeadings(body: string): Heading[] {
  const tree = unified().use(remarkParse).use(remarkGfm).parse(body) as MdastRoot;
  return collectHeadings(tree);
}

/**
 * 同じ AST から目次と Preview の移動先を作る。画像の代替テキストも一致させる。
 * Preview 用に、見出しノードへ id（hProperties）を書き込む。
 */
export function collectHeadings(tree: MdastRoot): Heading[] {
  const slug = slugger();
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
