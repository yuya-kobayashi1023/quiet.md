/**
 * PDF 書き出しのための紙面（ADR-021）。
 *
 * Native の `export_pdf` は Window 全体を印刷する。Sidebar / TopBar / Editor を
 * 紙面から外して Preview だけを載せるために、書き出しの間だけこの要素を
 * body 直下へ置き、`print.css` の `@media print` で他を隠す。
 *
 * 紙面は常に Light。`data-theme="light"` で tokens.css の Light 値を
 * この subtree に再適用する。書体は画面の設定によらずサンセリフ（ADR-021 §5）。
 */

import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import * as deferredNative from "@/services/native-bridge/deferred";
import { NativeError } from "@/domain/document/errors";
import { Preview } from "./Preview";
import type { ShowToast } from "@/ui/components/Banner";
import "./print.css";

export interface PrintSheetProps {
  /** 書き出し先。Save dialog で決めた絶対パス。 */
  path: string;
  title: string;
  body: string;
  frontmatterRaw: string | null;
  baseDir: string;
  /** 完了で呼ぶ。失敗なら error に例外が入り、成功なら null。 */
  onDone: (path: string, error: unknown) => void;
}

export function PrintSheet({ path, title, body, frontmatterRaw, baseDir, onDone }: PrintSheetProps) {
  const sheet = useRef<HTMLDivElement>(null);
  // StrictMode は effect を 2 度走らせるが、印刷は 1 度でよい。
  const started = useRef(false);

  // フッタのタイトルは `@page` の margin box が描く。`@page` は root の
  // custom property しか見えないので、書き出しの間だけ root に置く。
  useEffect(() => {
    const root = document.documentElement;
    root.style.setProperty("--print-title", JSON.stringify(title));
    return () => {
      root.style.removeProperty("--print-title");
    };
  }, [title]);

  useEffect(() => {
    if (started.current) return;
    started.current = true;

    void (async () => {
      // 画像が読み込まれる前に印刷すると空の枠だけが紙面に残る。
      const images = Array.from(sheet.current?.querySelectorAll("img") ?? []);
      await Promise.all(images.map((img) => img.decode().catch(() => {})));
      try {
        await deferredNative.exportPdf(path);
        onDone(path, null);
      } catch (error) {
        onDone(path, error);
      }
    })();
    // 書き出しは mount 時の内容で 1 度だけ行う。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return createPortal(
    <div className="print-sheet" data-theme="light" ref={sheet} aria-hidden="true">
      <Preview
        title={title}
        body={body}
        frontmatterRaw={frontmatterRaw}
        baseDir={baseDir}
        typeface="sans"
        onOpenDocument={() => {}}
        onToggleTask={() => {}}
      />
    </div>,
    document.body,
  );
}

/**
 * 書き出しの結果を Toast で返す（ADR-021）。
 *
 * 呼ばれるのは PrintSheet が動いた後なので、このモジュールは読み込み済み。
 * App の Entry JS に文言を持たせないためにここへ置く（docs/knowledge/lazy-loading-entry-budget.md）。
 */
export function notifyPdfDone(showToast: ShowToast, path: string, error: unknown): void {
  if (error) {
    showToast({
      urgency: "action_required",
      message: error instanceof NativeError ? error.message : "PDF を書き出せませんでした",
    });
    return;
  }
  showToast({
    urgency: "direct_response_exception",
    message: "PDF を保存しました",
    actions: [
      {
        label: "開く",
        // OS の既定のアプリで PDF そのものを開く。
        onClick: () =>
          void deferredNative
            .openPdf(path)
            .catch(() =>
              showToast({ urgency: "action_required", message: "PDF を開けませんでした" }),
            ),
      },
      {
        label: "フォルダを開く",
        // 保存先のフォルダを開き、書き出した PDF を選択状態にする。
        onClick: () =>
          void deferredNative
            .revealPath(path)
            .catch(() =>
              showToast({ urgency: "action_required", message: "保存先を開けませんでした" }),
            ),
      },
    ],
  });
}
