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

/** 見出しテキストから id を作る。重複時は連番を足す。 */
export function slugger(): (text: string) => string {
  const seen = new Map<string, number>();
  return (text: string): string => {
    const base =
      text
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s-]/gu, "")
        .trim()
        .replace(/\s+/g, "-") || "section";
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return count === 0 ? base : `${base}-${count}`;
  };
}

/** 見出しを AST から拾う。TOC はこれを使う。 */
export function extractHeadings(body: string): Heading[] {
  const tree = unified().use(remarkParse).use(remarkGfm).parse(body) as MdastRoot;
  const slug = slugger();
  const headings: Heading[] = [];

  visit(tree, "heading", (node) => {
    const text = mdastToString(node).trim();
    if (!text) return;
    headings.push({
      level: node.depth,
      text,
      id: slug(text),
      offset: node.position?.start.offset ?? 0,
    });
  });

  return headings;
}
