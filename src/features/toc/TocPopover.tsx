/**
 * Table of Contents（ADR-005 / U-020）。
 *
 * - 常設ペインにしない。Top bar の icon から Popover
 * - 階層は本文の見出しレベルそのまま。Title UI は含めない
 * - Esc / outside click で閉じる
 * - Desktop では選択後に閉じる（interactions.md §7）
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { EditorView } from "@codemirror/view";
import { previewDelayMs } from "@/domain/document/edit-performance";
import { extractHeadings, type Heading } from "@/domain/document/headings";
import type { ViewMode } from "@/services/settings-service";
import { useActiveHeading } from "./use-active-heading";
import "./toc.css";

interface TocOutlineProps {
  /** 文書切替・再読込の識別子（`${loadId}:${path}`）。変わったら遅延せず即時更新する。 */
  documentKey?: string;
  body: string;
  mode: ViewMode;
  editorPane: RefObject<HTMLElement | null>;
  previewPane: RefObject<HTMLElement | null>;
  editorView: RefObject<EditorView | null>;
  onSelect: (heading: Heading, index: number) => void;
  onClose: () => void;
}

/**
 * 見出しの抽出と現在地の追跡をまとめた目次。App から遅延読み込みする単位
 * （見出し抽出の remark を初期バンドルに含めない）。
 */
export function TocOutline({
  documentKey = "",
  body,
  mode,
  editorPane,
  previewPane,
  editorView,
  onSelect,
  onClose,
}: TocOutlineProps) {
  const [debounced, setDebounced] = useState(() => ({ key: documentKey, body }));
  const lastRendered = useRef({ key: documentKey, body });
  const delay = previewDelayMs(body.length);

  let effectiveBody: string;
  if (delay === 0 || lastRendered.current.key !== documentKey) {
    effectiveBody = body;
  } else if (debounced.key === documentKey && debounced.body === body) {
    effectiveBody = body;
  } else {
    effectiveBody = lastRendered.current.body;
  }
  lastRendered.current = { key: documentKey, body: effectiveBody };

  useEffect(() => {
    if (effectiveBody === body) return;
    const timer = window.setTimeout(() => setDebounced({ key: documentKey, body }), delay);
    return () => window.clearTimeout(timer);
  }, [body, delay, documentKey, effectiveBody]);

  const headings = useMemo(() => extractHeadings(effectiveBody), [effectiveBody]);
  const activeIndex = useActiveHeading({ headings, mode, editorPane, previewPane, editorView });
  return (
    <TocPopover headings={headings} activeIndex={activeIndex} onSelect={onSelect} onClose={onClose} />
  );
}

interface TocPopoverProps {
  headings: Heading[];
  activeIndex: number | null;
  onSelect: (heading: Heading, index: number) => void;
  onClose: () => void;
}

export function TocPopover({ headings, activeIndex, onSelect, onClose }: TocPopoverProps) {
  const ref = useRef<HTMLDivElement>(null);
  const focused = useRef(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        ref.current?.parentElement?.querySelector("button")?.focus();
        onClose();
      }
    };
    const onDown = (e: MouseEvent) => {
      // 目次ボタン自身のクリックは TopBar の toggle に任せる。
      if (!ref.current?.parentElement?.contains(e.target as Node)) onClose();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onDown);
    };
  }, [onClose]);

  useLayoutEffect(() => {
    if (focused.current || activeIndex == null) return;
    focused.current = true;
    const items = ref.current?.querySelectorAll<HTMLButtonElement>(".toc-item");
    (items?.[activeIndex] ?? items?.[0] ?? ref.current)?.focus();
  }, [activeIndex]);

  return (
    <div className="toc-popover" ref={ref} tabIndex={-1} role="dialog" aria-label="目次">
      <div className="toc-label">目次</div>
      {headings.length === 0 ? (
        <p className="toc-empty">本文に見出しを追加すると、ここに表示されます。</p>
      ) : (
        <nav className="toc-list" aria-label="本文の見出し">
          {headings.map((heading, index) => (
            <button
              key={`${heading.id}-${index}`}
              type="button"
              aria-current={index === activeIndex ? "location" : undefined}
              title={heading.text}
              onKeyDown={(e) => {
                const last = headings.length - 1;
                let next: number;
                switch (e.key) {
                  case "ArrowDown":
                    next = Math.min(index + 1, last);
                    break;
                  case "ArrowUp":
                    next = Math.max(index - 1, 0);
                    break;
                  case "Home":
                    next = 0;
                    break;
                  case "End":
                    next = last;
                    break;
                  default:
                    return;
                }
                e.preventDefault();
                ref.current?.querySelectorAll<HTMLButtonElement>(".toc-item")[next]?.focus();
              }}
              className={`toc-item toc-item--${heading.level}${
                index === activeIndex ? " is-active" : ""
              }`}
              onClick={() => onSelect(heading, index)}
            >
              <span className="toc-item-text">{heading.text}</span>
            </button>
          ))}
        </nav>
      )}
    </div>
  );
}
