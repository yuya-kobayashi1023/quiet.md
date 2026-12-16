/**
 * Top bar。
 *
 * ui-spec.md §4 / §5 / §6:
 * - Tabs は禁止。左は Breadcrumb（現在位置を示すだけ）
 * - 中央寄りに Live（または Source）/ Split / Read
 * - 右に TOC / Command palette / More
 */

import { useEffect, useRef, useState } from "react";
import type { EditMode, ViewMode } from "@/services/settings-service";
import {
  CheckIcon,
  ChevronDownIcon,
  ContentsIcon,
  FolderIcon,
  MoreIcon,
  SearchIcon,
} from "@/ui/components/icons";
import { WindowControls } from "./WindowControls";
import "./shell.css";

interface TopBarProps {
  editMode: EditMode;
  dirty: boolean;
  onEditMode: (mode: EditMode) => void;
  breadcrumb: string[];
  viewMode: ViewMode;
  tocOpen: boolean;
  onViewMode: (mode: ViewMode) => void;
  onToggleToc: () => void;
  onOpenPalette: () => void;
  onMore: (position: { x: number; y: number }) => void;
  onPrefetchPreview?: () => void;
  onPrefetchToc?: () => void;
  children?: React.ReactNode;
}

const EDIT_MODES = [
  { value: "live", label: "ライブ編集", description: "編集中の箇所だけ記法を表示" },
  { value: "source", label: "ソース編集", description: "すべての記法を表示" },
] as const;

function ViewIcon({ mode }: { mode: ViewMode | EditMode }) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      {mode === "split" ? (
        <>
          <rect x="2" y="2" width="12" height="12" rx="2" />
          <path d="M8 2v12" />
        </>
      ) : mode === "read" ? (
        <path d="M8 4Q5 2 1 3v10q4-1 7 1 3-2 7-1V3q-4-1-7 1v10" />
      ) : mode === "source" ? (
        <path d="m5 4-4 4 4 4m6-8 4 4-4 4M9 2 7 14" />
      ) : (
        <path d="m2 11 9-9q1-1 2 0l1 1q1 1 0 2l-9 9-4 1zM9 4l3 3M9 14h6" />
      )}
    </svg>
  );
}

export function TopBar({
  editMode,
  dirty,
  onEditMode,
  breadcrumb,
  viewMode,
  tocOpen,
  onViewMode,
  onToggleToc,
  onOpenPalette,
  onMore,
  onPrefetchPreview,
  onPrefetchToc,
  children,
}: TopBarProps) {
  const [open, setOpen] = useState(false);
  const switcher = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    switcher.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus();
    const outside = (event: Event) => {
      if (!switcher.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
    };
  }, [open]);
  useEffect(() => setOpen(false), [viewMode, editMode]);
  const modes = [
    { value: "write", label: editMode === "live" ? "Live" : "Source", shortcut: "Ctrl+1" },
    { value: "split", label: "Split", shortcut: "Ctrl+2" },
    { value: "read", label: "Read", shortcut: "Ctrl+3" },
  ] as const;
  return (
    /*
     * Top bar 自体が title bar を兼ねる（ADR-010）。
     * `deep` にすると子孫のどこを掴んでもドラッグになる。button / input は
     * Tauri 側のハンドラが自動で除外するので、個別の指定は要らない。
     */
    <header className="topbar" data-tauri-drag-region="deep">
      <nav className="breadcrumb" aria-label="現在位置">
        <FolderIcon />
        {breadcrumb.map((segment, index) => (
          <span key={`${segment}-${index}`}>
            {index > 0 ? <span className="breadcrumb-sep">›</span> : null}
            <span className={index === breadcrumb.length - 1 ? "breadcrumb-current" : ""}>
              {segment}
            </span>
          </span>
        ))}
        {dirty && <span className="breadcrumb-dot" aria-label="未保存" />}
      </nav>

      <div
        className="view-control"
        ref={switcher}
        onKeyDown={(event) => {
          if (event.target === trigger.current && event.key === "ArrowDown") {
            event.preventDefault();
            setOpen(true);
          }
          if (open && event.key === "Escape") {
            event.stopPropagation();
            setOpen(false);
            trigger.current?.focus();
          }
        }}
      >
        <div className="view-switch" role="tablist" aria-label="表示モード">
          {modes.map((mode) => (
            <button
              ref={mode.value === "write" ? trigger : undefined}
              key={mode.value}
              type="button"
              role="tab"
              aria-selected={viewMode === mode.value}
              className={viewMode === mode.value ? "is-active" : ""}
              title={`${mode.label} (${mode.shortcut})`}
              aria-expanded={mode.value === "write" ? open : undefined}
              onPointerEnter={mode.value !== "write" ? onPrefetchPreview : undefined}
              onFocus={mode.value !== "write" ? onPrefetchPreview : undefined}
              onClick={(event) => {
                const arrow = event.target instanceof Element && event.target.closest(".edit-chevron");
                if (mode.value === "write" && (viewMode === "write" || arrow)) setOpen(!open);
                else {
                  setOpen(false);
                  onViewMode(mode.value);
                }
              }}
            >
              <ViewIcon mode={mode.value === "write" ? editMode : mode.value} />
              {mode.label}
              {mode.value === "write" && <ChevronDownIcon className="edit-chevron" />}
            </button>
          ))}
        </div>
        {open && (
          <div
            className="edit-choices"
            role="group"
            aria-label="編集方式"
            onKeyDown={(event) => {
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                const choices = event.currentTarget.querySelectorAll("button");
                const next = event.target === choices[0] ? choices[1] : choices[0];
                next?.focus();
              }
            }}
          >
            {EDIT_MODES.map((mode) => (
              <button
                key={mode.value}
                type="button"
                aria-pressed={mode.value === editMode}
                onClick={() => {
                  onEditMode(mode.value);
                  setOpen(false);
                  trigger.current?.focus();
                }}
              >
                <ViewIcon mode={mode.value} />
                <span>
                  {mode.label}
                  <small>{mode.description}</small>
                </span>
                {mode.value === editMode && <CheckIcon />}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Window controls を含めて 1 つの列にする。中央の View switch を
          Top bar の中心に保つため、grid の列数は 3 のまま変えない。 */}
      <div className="topbar-right">
        <div className="top-actions">
          <div className="toc-control">
            <button
              type="button"
              className="icon-btn"
              aria-label="目次"
              aria-expanded={tocOpen}
              title="目次"
              onPointerEnter={onPrefetchToc}
              onFocus={onPrefetchToc}
              onClick={onToggleToc}
            >
              <ContentsIcon />
            </button>
            {children}
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label="コマンドパレット"
            title="コマンドパレット (Ctrl+K)"
            onClick={onOpenPalette}
          >
            <SearchIcon />
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label="その他"
            title="その他"
            onClick={(e) => {
              const rect = e.currentTarget.getBoundingClientRect();
              onMore({ x: rect.right - 200, y: rect.bottom + 4 });
            }}
          >
            <MoreIcon />
          </button>
        </div>

        <WindowControls />
      </div>
    </header>
  );
}

/**
 * Status bar。
 *
 * ui-spec.md §12: 左は Ln / Col / 文字数、右は UTF-8 / Markdown / Spaces。
 * **保存済み状態は出さない**（ADR-003）。
 *
 * 改行コードを出すのは、保持していることをユーザーが確認できるようにするため。
 */
export function StatusBar({
  line,
  column,
  count,
  countMode,
  lineEnding,
  tabWidth,
  onToggleCountMode,
}: {
  line: number;
  column: number;
  count: number;
  countMode: "characters" | "words";
  lineEnding: "lf" | "crlf";
  tabWidth: number;
  onToggleCountMode: () => void;
}) {
  return (
    <footer className="statusbar">
      <div className="status-group">
        <span>
          Ln {line}, Col {column}
        </span>
        <button
          type="button"
          className="status-button"
          onClick={onToggleCountMode}
          title="文字数と語数を切り替える"
        >
          {countMode === "characters" ? `${count} 文字` : `${count} words`}
        </button>
      </div>
      <div className="status-group">
        <span>UTF-8</span>
        <span>{lineEnding === "crlf" ? "CRLF" : "LF"}</span>
        <span>Markdown</span>
        <span>スペース {tabWidth}</span>
      </div>
    </footer>
  );
}
