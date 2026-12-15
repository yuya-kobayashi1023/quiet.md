/**
 * ノートからの相対パスの解決。
 *
 * `markdown.ts`（HTML 描画）から分離しているのは、App が本文リンクを開くだけで
 * Markdown の描画系（remark / rehype / highlight.js）を読み込まないため。
 */

export const PROTOCOL = /^[a-z][a-z0-9+.-]*:/i;

/**
 * `baseDir` からの相対パスを絶対パスにする。
 *
 * `..` はここで畳む。asset protocol は `..` を含むパスをスコープ外として弾くので、
 * サブフォルダのノートから `../assets/x.png` を参照したときに表示されなくなる。
 */
export function joinPath(baseDir: string, relative: string): string {
  const sep = baseDir.includes("\\") ? "\\" : "/";
  const segments = baseDir.replace(/[\\/]$/, "").split(/[\\/]/);
  for (const part of relative.split("/")) {
    if (part === "..") {
      if (segments.length > 1) segments.pop();
    } else if (part !== "." && part !== "") {
      segments.push(part);
    }
  }
  return segments.join(sep);
}

/** Live と Preview 共通。呼び出し側は Workspace の一覧にあるパスだけを開く。 */
export function relativeNoteTarget(baseDir: string, href: string): string | null {
  try {
    const path = decodeURIComponent(href.split("#", 1)[0]!).replaceAll("\\", "/");
    if (!baseDir || path.startsWith("/") || PROTOCOL.test(path) || !/\.(md|markdown)$/i.test(path)) {
      return null;
    }
    return joinPath(baseDir, path);
  } catch {
    return null;
  }
}
