/**
 * Inline banner と Toast。
 *
 * U-022: Conflict / Save error / External delete は Editor 上部の Inline banner。
 * Modal にしない（入力を止めない）。Toast にしない（消えてはいけない）。
 *
 * U-026: Toast は 1 種類だけ。Status bar のすぐ上、同時表示は 1 件。
 * データ損失に関わる通知は Toast にしない。
 */

import { useEffect, useRef } from "react";
import type { DocumentProblem } from "@/domain/document/types";
import { WarningIcon } from "@/ui/components/icons";
import "./banner.css";

export interface BannerAction {
  label: string;
  onClick: () => void;
}

/**
 * Toast の緊急度区分（ADR-036 §3.1）。
 *
 * 一般的な "info_only"（知らせるだけ）や単独の "data_risk" は型として存在させず、
 * Toast へ渡せないようにする。
 */
export type ToastUrgency =
  | "action_required"
  | "data_risk_supplement"
  | "direct_response_exception";

/**
 * 段階移行中の既存過剰通知 13 件だけを通す一時型（ADR-036 §2.2(A) / §3.2）。
 * `scripts/notification-exceptions.json` に登録された箇所のみ `check-drift` が許可する。
 * 13 件の是正が完了し台帳が 0 件になったら、この一時型ごと削除する。
 */
export type LegacyToastUrgency = "legacy_info_only";

export interface ToastRequest {
  urgency: ToastUrgency | LegacyToastUrgency;
  message: string;
  actions?: BannerAction[];
}

export type ShowToast = (request: ToastRequest) => void;

export function ProblemBanner({
  problem,
  actions,
}: {
  problem: Pick<DocumentProblem, "message">;
  actions: BannerAction[];
}) {
  return (
    <div className="banner" role="alert">
      {/* 色だけで伝えない。icon と文言を必ず添える（principles §9）。 */}
      <WarningIcon className="banner-icon" />
      <div className="banner-body">
        <p className="banner-message">{problem.message}</p>
        <div className="banner-actions">
          {actions.map((action) => (
            <button key={action.label} type="button" onClick={action.onClick}>
              {action.label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

export interface ToastState {
  id: number;
  message: string;
  actions: BannerAction[];
}

export function Toast({
  toast,
  onDismiss,
}: {
  toast: ToastState | null;
  onDismiss: () => void;
}) {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!toast) return;
    if (timer.current) clearTimeout(timer.current);
    // Action を持つ場合 6 秒、持たない場合 3 秒（U-026）。
    timer.current = setTimeout(onDismiss, toast.actions.length > 0 ? 6000 : 3000);
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, [toast, onDismiss]);

  if (!toast) return null;

  return (
    <div className="toast" role="status" aria-live="polite">
      <span className="toast-message">{toast.message}</span>
      {toast.actions.map((action) => (
        <button
          key={action.label}
          type="button"
          className="toast-action"
          onClick={() => {
            action.onClick();
            onDismiss();
          }}
        >
          {action.label}
        </button>
      ))}
    </div>
  );
}
