/**
 * Top bar の「その他」メニュー。
 *
 * 押すまで要らないので遅延読み込みする（docs/knowledge/lazy-loading-entry-budget.md）。
 * App は起動して手が空いたら先読みする。
 */
import type { RefObject } from "react";
import { addMetadata, type EditorRef } from "@/features/compare/editor-content";

interface Props {
  position: { x: number; y: number };
  /** Front Matter がない文書にだけ「Metadata を追加」を出す（U-018）。 */
  canAddMetadata: boolean;
  editorView: EditorRef;
  /** Editor の外に持つ Front Matter（本文の前に付けて文書にする）。 */
  frontmatterPrefix: RefObject<string>;
  onFind: () => void;
  onSearchAll: () => void;
  onOpenWorkspace: () => void;
  onOpenSettings: () => void;
  onClose: () => void;
}

export function MoreMenu({
  position,
  canAddMetadata,
  editorView,
  frontmatterPrefix,
  onFind,
  onSearchAll,
  onOpenWorkspace,
  onOpenSettings,
  onClose,
}: Props) {
  const item = (label: string, run: () => void) => (
    <button
      type="button"
      role="menuitem"
      onClick={() => {
        run();
        onClose();
      }}
    >
      {label}
    </button>
  );
  return (
    <div
      className="context-menu"
      role="menu"
      style={{ left: position.x, top: position.y }}
      onMouseLeave={onClose}
    >
      {/* 常設ボタンは増やさない（U-018）。 */}
      {canAddMetadata ? item("Metadata を追加", () => addMetadata(editorView, frontmatterPrefix)) : null}
      {item("この文書内を検索", onFind)}
      {item("ワークスペース内を検索", onSearchAll)}
      {item("フォルダを開く…", onOpenWorkspace)}
      {item("設定", onOpenSettings)}
    </div>
  );
}
