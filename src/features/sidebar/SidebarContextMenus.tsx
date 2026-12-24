import { useCallback } from "react";
import type { DocumentSummary } from "@/domain/document/types";
import type { RecentFile } from "@/domain/document/recents";
import type { WorkspaceEntry } from "@/domain/document/workspaces";
import { ContextMenu, ContextMenuItem } from "@/ui/components/ContextMenu";

/** Context menu（interactions.md §13）。 */
export function FileContextMenu({
  document: doc,
  position,
  archived,
  pinned,
  onClose,
  onAction,
}: {
  document: DocumentSummary;
  position: { x: number; y: number };
  archived: boolean;
  pinned: boolean;
  onClose: () => void;
  onAction: (action: string, doc: DocumentSummary) => void;
}) {
  const run = useCallback(
    (action: string) => {
      onAction(action, doc);
      onClose();
    },
    [doc, onAction, onClose],
  );

  return (
    <ContextMenu position={position} onClose={onClose}>
      <ContextMenuItem onClick={() => run("open")}>開く</ContextMenuItem>
      <ContextMenuItem onClick={() => run("open-new-window")}>
        新しいウィンドウで開く
      </ContextMenuItem>
      <hr />
      <ContextMenuItem onClick={() => run("rename")}>名前を変更</ContextMenuItem>
      <ContextMenuItem onClick={() => run("history")}>変更履歴…</ContextMenuItem>
      {!archived ? <ContextMenuItem onClick={() => run("duplicate")}>複製</ContextMenuItem> : null}
      <ContextMenuItem onClick={() => run("copy-path")}>パスをコピー</ContextMenuItem>
      <ContextMenuItem onClick={() => run("reveal")}>エクスプローラーで表示</ContextMenuItem>
      <hr />
      <ContextMenuItem onClick={() => run(pinned ? "unpin" : "pin")}>
        {pinned ? "ピン止めを外す" : "ピン止め"}
      </ContextMenuItem>
      <ContextMenuItem onClick={() => run(archived ? "restore" : "archive")}>
        {archived ? "アーカイブから戻す" : "アーカイブ"}
      </ContextMenuItem>
    </ContextMenu>
  );
}

/**
 * まとめて選択した行の Context menu（ADR-024 §7）。
 *
 * 1 件にしか意味を持たない操作（開く・名前を変更）と、実行のたびにウィンドウや
 * ファイルが増える操作（新しいウィンドウで開く・複製）は出さない。
 * Archive とピン止めの項目は、選択の中に変えられる行があるときだけ出す。
 */
export function MultiFileContextMenu({
  paths,
  position,
  archived,
  pinned,
  onClose,
  onAction,
}: {
  paths: string[];
  position: { x: number; y: number };
  archived: string[];
  pinned: string[];
  onClose: () => void;
  onAction: (action: string, paths: string[]) => void;
}) {
  const run = (action: string) => {
    onAction(action, paths);
    onClose();
  };

  const archivedSet = new Set(archived);
  const pinnedSet = new Set(pinned);
  const hasArchived = paths.some((path) => archivedSet.has(path));
  const hasUnarchived = paths.some((path) => !archivedSet.has(path));
  const hasPinned = paths.some((path) => pinnedSet.has(path));
  const hasUnpinned = paths.some((path) => !pinnedSet.has(path));

  return (
    <ContextMenu position={position} onClose={onClose}>
      <p className="context-menu-head">{paths.length} 件を選択中</p>
      <hr />
      {hasUnarchived ? (
        <ContextMenuItem onClick={() => run("archive")}>アーカイブ</ContextMenuItem>
      ) : null}
      {hasArchived ? (
        <ContextMenuItem onClick={() => run("restore")}>アーカイブから戻す</ContextMenuItem>
      ) : null}
      <hr />
      {hasUnpinned ? (
        <ContextMenuItem onClick={() => run("pin")}>ピン止め</ContextMenuItem>
      ) : null}
      {hasPinned ? (
        <ContextMenuItem onClick={() => run("unpin")}>ピン止めを外す</ContextMenuItem>
      ) : null}
      <hr />
      <ContextMenuItem onClick={() => run("copy-path")}>パスをコピー</ContextMenuItem>
      <hr />
      <ContextMenuItem onClick={() => run("clear-selection")}>選択を解除</ContextMenuItem>
    </ContextMenu>
  );
}

/**
 * Recent 行の Context menu（ADR-013）。
 *
 * Workspace の外にあるファイルなので、Archive・Rename・複製は出さない。
 * Archive は Workspace metadata の相対パスに紐づくため、そもそも適用できない。
 */
export function RecentContextMenu({
  file,
  position,
  onClose,
  onAction,
}: {
  file: RecentFile;
  position: { x: number; y: number };
  onClose: () => void;
  onAction: (action: string, file: RecentFile) => void;
}) {
  const run = (action: string) => {
    onAction(action, file);
    onClose();
  };

  return (
    <ContextMenu position={position} onClose={onClose}>
      <ContextMenuItem onClick={() => run("open")}>開く</ContextMenuItem>
      <ContextMenuItem onClick={() => run("open-new-window")}>
        新しいウィンドウで開く
      </ContextMenuItem>
      <hr />
      <ContextMenuItem onClick={() => run("open-folder")}>
        このフォルダを Workspace として開く
      </ContextMenuItem>
      <ContextMenuItem onClick={() => run("copy-path")}>パスをコピー</ContextMenuItem>
      <ContextMenuItem onClick={() => run("reveal")}>エクスプローラーで表示</ContextMenuItem>
      <hr />
      <ContextMenuItem onClick={() => run("forget")}>履歴から削除</ContextMenuItem>
    </ContextMenu>
  );
}

/**
 * Workspace 履歴の Context menu（ADR-016）。
 *
 * 対象はフォルダなので、ファイル向けの操作（名前変更・複製・Archive）は出さない。
 */
export function WorkspaceContextMenu({
  entry,
  position,
  onClose,
  onAction,
}: {
  entry: WorkspaceEntry;
  position: { x: number; y: number };
  onClose: () => void;
  onAction: (action: string, entry: WorkspaceEntry) => void;
}) {
  const run = (action: string) => {
    onAction(action, entry);
    onClose();
  };

  return (
    <ContextMenu position={position} onClose={onClose}>
      <ContextMenuItem onClick={() => run("open")}>開く</ContextMenuItem>
      <ContextMenuItem onClick={() => run("open-new-window")}>
        新しいウィンドウで開く
      </ContextMenuItem>
      <hr />
      <ContextMenuItem onClick={() => run("copy-path")}>パスをコピー</ContextMenuItem>
      <ContextMenuItem onClick={() => run("reveal")}>エクスプローラーで表示</ContextMenuItem>
      <hr />
      <ContextMenuItem onClick={() => run("forget")}>履歴から削除</ContextMenuItem>
    </ContextMenu>
  );
}
