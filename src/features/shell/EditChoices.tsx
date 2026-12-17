/**
 * 編集方式（Live / Source）の選択（ADR-030）。Top bar の Write タブから開く。
 *
 * 押すまで要らないので遅延読み込みする（docs/knowledge/lazy-loading-entry-budget.md）。
 */

import { useLayoutEffect, useRef } from "react";
import type { EditMode } from "@/services/settings-service";
import { CheckIcon } from "@/ui/components/deferred-icons";
import { ViewIcon } from "./ViewIcon";

const EDIT_MODES = [
  { value: "live", label: "ライブ編集", description: "編集中の箇所だけ記法を表示" },
  { value: "source", label: "ソース編集", description: "すべての記法を表示" },
] as const;

export function EditChoices({
  editMode,
  onSelect,
}: {
  editMode: EditMode;
  onSelect: (mode: EditMode) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  // 開いたら選択中の方式へフォーカスを置く。
  useLayoutEffect(() => {
    ref.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus();
  }, []);
  return (
    <div
      ref={ref}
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
          onClick={() => onSelect(mode.value)}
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
  );
}
