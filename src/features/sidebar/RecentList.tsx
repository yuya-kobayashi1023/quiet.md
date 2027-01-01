/**
 * Sidebar の「最近のファイル」の一覧（ADR-013）。
 *
 * 区分は畳んだ状態で始まるので、開くまで要らない。遅延読み込みし、
 * Sidebar は起動して手が空いたら先読みする（docs/knowledge/lazy-loading-entry-budget.md）。
 */

import type { SaveState } from "@/domain/document/types";
import { RECENT_COLLAPSED_COUNT, type RecentFile } from "@/domain/document/recents";
import { FileIcon } from "@/ui/components/deferred-icons";
import { useTruncationTooltip } from "@/ui/components/truncation-tooltip";
import { SaveDot } from "./SaveDot";

/**
 * Recent の 1 行。
 *
 * Workspace の外にあるので相対パスを持たない。名前が同じファイルが並びうるため、
 * Tooltip では常にフルパスを見せる。
 */
function RecentRow({
  file,
  active,
  flash,
  saveState,
  onSelect,
  onContextMenu,
}: {
  file: RecentFile;
  active: boolean;
  flash?: boolean;
  saveState: SaveState;
  onSelect: (file: RecentFile) => void;
  onContextMenu: (file: RecentFile, position: { x: number; y: number }) => void;
}) {
  const { ref, tooltip, handlers } = useTruncationTooltip(file.path, { always: true });

  return (
    <>
      <button
        type="button"
        className={`tree-row tree-row--file${active ? " is-active" : ""}${
          flash ? " is-quiet-flash" : ""
        }`}
        style={{ paddingLeft: "8px" }}
        aria-current={active ? "true" : undefined}
        onClick={() => onSelect(file)}
        onContextMenu={(e) => {
          e.preventDefault();
          onContextMenu(file, { x: e.clientX, y: e.clientY });
        }}
        {...handlers}
      >
        <FileIcon className="tree-icon" />
        <span className="tree-label" ref={ref}>
          {file.filename}
        </span>
        {active ? <SaveDot state={saveState} /> : null}
      </button>
      {tooltip}
    </>
  );
}

export function RecentList({
  recents,
  expanded,
  activePath,
  flash,
  saveState,
  onToggleExpanded,
  onSelect,
  onContextMenu,
}: {
  recents: RecentFile[];
  /** More で全件を出しているか。Sidebar が持つ（区分を畳み直しても保つ）。 */
  expanded: boolean;
  activePath: string | null;
  flash?: readonly string[];
  saveState: SaveState;
  onToggleExpanded: () => void;
  onSelect: (file: RecentFile) => void;
  onContextMenu: (file: RecentFile, position: { x: number; y: number }) => void;
}) {
  return (
    <>
      <div className="recent-list" id="recent-list">
        {(expanded ? recents : recents.slice(0, RECENT_COLLAPSED_COUNT)).map((file) => (
          <RecentRow
            key={file.path}
            file={file}
            active={file.path === activePath}
            flash={flash?.includes(file.path)}
            saveState={saveState}
            onSelect={onSelect}
            onContextMenu={onContextMenu}
          />
        ))}
      </div>
      {recents.length > RECENT_COLLAPSED_COUNT ? (
        <button
          type="button"
          className="recent-more"
          aria-expanded={expanded}
          onClick={onToggleExpanded}
        >
          {expanded ? "Less" : `More (${recents.length - RECENT_COLLAPSED_COUNT})`}
        </button>
      ) : null}
    </>
  );
}
