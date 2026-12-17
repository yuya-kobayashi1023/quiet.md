/**
 * Tooltip の吹き出し（ui-spec.md §2 / interactions.md §11）。
 *
 * Tooltip.tsx から遅延読み込みする。位置は anchor の右、はみ出すなら左。
 */

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import "./tooltip.css";

export function Tooltip({
  id,
  text,
  anchor,
  shortcut,
}: {
  id?: string;
  text: string;
  anchor: DOMRect;
  /** 渡すとボタンの名前として出す（UI の字）。渡さなければファイル名・パス用（等幅）。 */
  shortcut?: string | null;
}) {
  const [style, setStyle] = useState<React.CSSProperties>({
    left: anchor.right + 9,
    top: anchor.top + anchor.height / 2,
    visibility: "hidden",
  });
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const wouldOverflow = anchor.right + 9 + rect.width > window.innerWidth - 12;
    setStyle({
      left: wouldOverflow ? Math.max(12, anchor.left - rect.width - 9) : anchor.right + 9,
      top: Math.min(
        Math.max(12, anchor.top + anchor.height / 2),
        window.innerHeight - rect.height - 12,
      ),
      visibility: "visible",
    });
  }, [anchor]);

  return createPortal(
    <div
      ref={ref}
      id={id}
      role="tooltip"
      className={shortcut === undefined ? "tooltip" : "tooltip tooltip--label"}
      style={style}
    >
      {text}
      {shortcut ? <span className="tooltip-key">{shortcut}</span> : null}
    </div>,
    document.body,
  );
}
