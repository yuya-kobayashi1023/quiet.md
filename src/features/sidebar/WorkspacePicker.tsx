/**
 * Workspace の切り替えドロップダウン（ADR-016）。
 *
 * 押すまで要らないので Sidebar から分けて遅延読み込みする
 * （docs/knowledge/lazy-loading-entry-budget.md）。Sidebar は起動して手が空いたら先読みする。
 */

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { isSameWorkspace, relativeOpenedAt, type WorkspaceEntry } from "@/domain/document/workspaces";
import { PlusIcon, WorkspaceIcon } from "@/ui/components/icons";
import { useTruncationTooltip } from "@/ui/components/truncation-tooltip";

/**
 * Workspace 履歴の 1 件（ADR-016）。
 *
 * 表示名はフォルダ名だけなので、同名フォルダが並びうる。Tooltip は常にフルパス。
 * 右端に相対時刻を添える。並び順そのものが「新しい順」なので、絶対時刻は出さない。
 */
function WorkspaceMenuItem({
  entry,
  current,
  onSelect,
  onContextMenu,
}: {
  entry: WorkspaceEntry;
  current: boolean;
  onSelect: (entry: WorkspaceEntry) => void;
  onContextMenu: (entry: WorkspaceEntry, position: { x: number; y: number }) => void;
}) {
  const { ref, tooltip, handlers } = useTruncationTooltip(entry.path, { always: true });

  return (
    <>
      <button
        type="button"
        role="menuitem"
        className={`ws-item${current ? " is-current" : ""}`}
        aria-current={current ? "true" : undefined}
        onClick={() => onSelect(entry)}
        onContextMenu={(e) => {
          e.preventDefault();
          onContextMenu(entry, { x: e.clientX, y: e.clientY });
        }}
        {...handlers}
      >
        <WorkspaceIcon className="tree-icon" />
        <span className="ws-item-name" ref={ref}>
          {entry.name}
        </span>
        <span className="ws-item-time">{relativeOpenedAt(entry.openedAt)}</span>
      </button>
      {tooltip}
    </>
  );
}

/**
 * Workspace の切り替えドロップダウン（ADR-016）。
 *
 * `.tree` は overflow を持つので、この Popover は `.tree` の外・Sidebar 直下に置く。
 * 位置は開いた時点の anchor から決める。
 */
export function WorkspacePicker({
  workspaces,
  workspaceRoot,
  anchor,
  collapsed,
  onSelect,
  onOpenWorkspace,
  onContextMenu,
  onClose,
}: {
  workspaces: WorkspaceEntry[];
  workspaceRoot: string | null;
  anchor: HTMLElement | null;
  collapsed: boolean;
  onSelect: (entry: WorkspaceEntry) => void;
  onOpenWorkspace: () => void;
  onContextMenu: (entry: WorkspaceEntry, position: { x: number; y: number }) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);

  /*
   * 位置は開いた時点で確定させる（最初の paint から正しい位置に出す）。
   * 後から effect でずらすと、その 1 フレームぶん別の場所に見える。
   */
  const [top] = useState(() => {
    const parent = anchor?.closest(".sidebar");
    if (!anchor || !parent) return 0;
    return anchor.getBoundingClientRect().bottom - parent.getBoundingClientRect().top + 4;
  });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      onClose();
    };
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    window.addEventListener("keydown", onKey);
    // click ではなく mousedown。開閉ボタン側の toggle と二重発火しないよう遅らせる。
    const timer = setTimeout(() => window.addEventListener("mousedown", onDown), 0);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onDown);
    };
  }, [onClose]);

  // 開いた直後は今の Workspace へ focus を置く。無ければ先頭。
  useLayoutEffect(() => {
    const first = ref.current?.querySelector<HTMLButtonElement>('[role="menuitem"]');
    const current = ref.current?.querySelector<HTMLButtonElement>(".ws-item.is-current");
    (current ?? first)?.focus();
  }, []);

  /** ↑↓ で候補を移動する。末尾の「新しいワークスペースを開く」も移動先に含める。 */
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const items = Array.from(
      ref.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [],
    );
    if (items.length === 0) return;
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    const step = e.key === "ArrowDown" ? 1 : -1;
    const next = (index + step + items.length) % items.length;
    items[next]?.focus();
  };

  return (
    <div
      ref={ref}
      className={`ws-pop${collapsed ? " ws-pop--rail" : ""}`}
      role="menu"
      aria-label="Workspace"
      style={{ top }}
      onKeyDown={onKeyDown}
    >
      <div className="ws-list">
        {workspaces.map((entry) => (
          <WorkspaceMenuItem
            key={entry.path}
            entry={entry}
            current={isSameWorkspace(entry.path, workspaceRoot)}
            onSelect={onSelect}
            onContextMenu={onContextMenu}
          />
        ))}
      </div>
      {/* 一覧のスクロールに巻き込まれない位置に置く。履歴が空でもここは必ず出る。 */}
      <div className="ws-foot">
        <button type="button" role="menuitem" className="ws-item" onClick={onOpenWorkspace}>
          <PlusIcon className="tree-icon" />
          <span className="ws-item-name">新しいワークスペースを開く…</span>
        </button>
      </div>
    </div>
  );
}
