// 起動時のコードは使わないので、frontmatter-slice.ts と分ける（G-010）。
import { detectFrontmatter } from "./frontmatter-slice";

/** Front Matter を持たない文書へ Metadata を追加する（U-018 の `Add metadata`）。 */
export function addFrontmatter(text: string): string {
  const slice = detectFrontmatter(text);
  if (slice.raw != null) return text;
  const today = new Date().toISOString().slice(0, 10);
  return `---\ntags: []\nstatus: draft\ncreated: ${today}\n---\n\n${text}`;
}
