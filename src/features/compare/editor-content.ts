/** 比べる画面（競合・変更履歴）と Editor のあいだの受け渡し。 */
import type { RefObject } from "react";
import { isolateHistory } from "@codemirror/commands";
import type { EditorView } from "@codemirror/view";
import { detectFrontmatter } from "@/domain/document/frontmatter-slice";

export type EditorRef = RefObject<EditorView | null>;

/** IME の変換中なら、確定か取り消しまで待つ（AC-T-10）。待っているあいだは何も始めない。 */
export async function compositionSettled(editorView: EditorRef): Promise<void> {
  while (editorView.current?.compositionStarted) {
    const { contentDOM } = editorView.current;
    await new Promise<void>((resolve) =>
      contentDOM.addEventListener("compositionend", () => setTimeout(resolve, 0), { once: true }),
    );
  }
}

/**
 * 本文を 1 回の変更として Editor に出す。前後の入力とは混ぜないので、`Ctrl+Z` 1 回で出す前の本文に戻る。
 * Front Matter は Editor の外に持つので、`prefix` を替える（`Ctrl+Z` では戻らない）。
 */
export function showInEditor(content: string, editorView: EditorRef, prefix: RefObject<string>): void {
  const editor = editorView.current;
  const { bodyOffset } = detectFrontmatter(content);
  const body = content.slice(bodyOffset);
  prefix.current = content.slice(0, bodyOffset);
  if (editor && editor.state.doc.toString() !== body) {
    editor.dispatch({
      changes: { from: 0, to: editor.state.doc.length, insert: body },
      annotations: isolateHistory.of("full"),
      // 読み取り専用のあいだも、この変更だけは通す。
      filter: false,
    });
  }
}
