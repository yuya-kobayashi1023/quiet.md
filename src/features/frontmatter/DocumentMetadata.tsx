/**
 * 開いている文書の Metadata。変更を文書と Editor に反映する。
 * 画面と一緒に遅れて読み込めばよいので、起動時のコード（App.tsx）には置かない（G-010）。
 */
import { useCallback, type RefObject } from "react";
import { Transaction } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { detectFrontmatter, replaceFrontmatter } from "@/domain/document/frontmatter";
import { documentService } from "@/services/document-service";
import { Metadata } from "./Metadata";

interface DocumentMetadataProps {
  compact?: boolean;
  raw: string;
  editorView: RefObject<EditorView | null>;
  /** Editor の外に持つ Front Matter（ADR-002）。 */
  frontmatterPrefix: RefObject<string>;
}

export function DocumentMetadata({ compact, raw, editorView, frontmatterPrefix }: DocumentMetadataProps) {
  const change = useCallback((nextRaw: string) => {
    const current = documentService.session?.text;
    if (current == null) return;
    const next = replaceFrontmatter(current, nextRaw);
    documentService.edit(next);

    // 本文に書いた Front Matter をここで替えた・Raw に閉じフェンスを書いたときは、本文との境目が動く。
    // Editor の本文も合わせないと、次の入力が古い本文で上書きする（#128）。
    const view = editorView.current;
    const { body, bodyOffset } = detectFrontmatter(next);
    const shown = view?.state.doc.toString();
    if (!view || shown == null || shown === body) return;
    let same = 0;
    while (same < Math.min(shown.length, body.length) && shown.at(-1 - same) === body.at(-1 - same)) same++;
    frontmatterPrefix.current = next.slice(0, bodyOffset);
    view.dispatch({
      changes: { from: 0, to: shown.length - same, insert: body.slice(0, body.length - same) },
      annotations: Transaction.addToHistory.of(false),
      filter: false,
    });
  }, [editorView, frontmatterPrefix]);

  return <Metadata compact={compact} raw={raw} onChangeRaw={change} />;
}
