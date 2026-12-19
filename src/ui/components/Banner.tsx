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
import { CheckIcon, WarningIcon } from "@/ui/components/icons";
import "./banner.css";

export interface BannerAction {
  label: string;
  onClick: () => void;
  /** 完了後のローカルフィードバック文言（例: コピー保存完了。ADR-036）。 */
  done?: string;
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

export interface ToastRequest {
  urgency: ToastUrgency;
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
        <div className="banner-actions" aria-live="off">
          {actions.map((action) => (
            <button
              key={action.label}
              type="button"
              className={action.done ? "is-done" : undefined}
              aria-label={action.done ? action.label : undefined}
              onClick={action.onClick}
            >
              {action.done ? (
                <span aria-hidden="true">
                  <CheckIcon className="banner-action-check" />
                  {action.done}
                </span>
              ) : (
                action.label
              )}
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
  // onDismiss は描画のたびに新しくなり得る。依存に入れると再描画のたびに数え直すので、ref で最新を呼ぶ。
  const dismiss = useRef(onDismiss);
  useEffect(() => {
    dismiss.current = onDismiss;
  }, [onDismiss]);

  useEffect(() => {
    if (!toast) return;
    // Action を持つ場合 6 秒、持たない場合 3 秒（U-026）。
    const timer = setTimeout(() => dismiss.current(), toast.actions.length > 0 ? 6000 : 3000);
    return () => clearTimeout(timer);
  }, [toast]);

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

/**
 * 視覚ノイズを出さずに支援技術へだけ伝える単一のライブリージョン（ADR-036 §2.3）。
 * 集中表示（zenMode）で Status bar が隠れても機能するよう、App 外側に常設する。
 */
export function QuietStatus({ message, seq }: { message: string; seq: number }) {
  return (
    <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
      {message ? <span key={seq}>{message}</span> : null}
    </div>
  );
}
