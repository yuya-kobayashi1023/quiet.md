/**
 * Front Matter の差し替えと新設。メタデータの画面と「Metadata を追加」だけが使うので、
 * 起動時のコード（`frontmatter-slice.ts`）から分けて遅延チャンクに置く（G-010）。
 */
import { detectFrontmatter } from "./frontmatter-slice";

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
