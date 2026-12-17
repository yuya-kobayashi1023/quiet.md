import type { EditMode, ViewMode } from "@/services/settings-service";

/** 表示モード・編集方式のアイコン。Top bar と編集方式の選択（EditChoices）で共有する。 */
export function ViewIcon({ mode }: { mode: ViewMode | EditMode }) {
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
