/**
 * Preview。
 *
 * ui-spec.md §11:
 * - `PREVIEW` ラベルを置かない
 * - Front Matter は Raw YAML ではなく意味を圧縮して出す
 * - Table は横幅超過時だけ横スクロール。縦の入れ子スクロールを作らない
 *
 * U-020: 本文の `#` は H1 のまま。先頭のタイトルは画面の chrome であり、
 * 文書の見出しではない（書き出し時も見出し構造に含めない）。
 *
 * 長文最適化:
 * - 通常サイズの文書は遅延 0ms で即時更新する
 * - 長文ではサイズに応じた適応デバウンスを適用し、連続入力中の再パースと DOM 全面差替を抑える
 * - 複数セクションに分かれる長文はセクション単位でメモ化描画し、未編集セクションの DOM を保つ
 */

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { previewDelayMs } from "@/domain/document/edit-performance";
import {
  COPY_BUTTON_CLASS,
  renderMarkdownSections,
  TASK_LINE_ATTR,
} from "@/domain/document/markdown";
import { parseFrontmatter } from "@/domain/document/frontmatter";
import { openExternal } from "@/services/native-bridge/deferred";
import * as native from "@/services/native-bridge";
import "./preview.css";

interface PreviewProps {
  /** 文書切替・再読込の識別子。変わったら遅延せず即時描画する。 */
  documentKey?: string;
  title: string;
  body: string;
  frontmatterRaw: string | null;
  baseDir: string;
  typeface: "serif" | "sans";
  /** コードブロックにコピーボタンを出す。画面の Preview だけ true。紙面（PrintSheet）は渡さない。 */
  copyButtons?: boolean;
  onOpenDocument: (relativeHref: string) => void;
  /** タスクのチェックボックスがクリックされた。line は本文の行番号（1 始まり）、expectedBody は描画時の本文。 */
  onToggleTask: (line: number, expectedBody: string) => void;
  /** 遅延読み込み後の初回描画完了を知らせる（Read モードでのスクロール復元用）。 */
  onRendered?: () => void;
}

/** Check を見せておく長さ。principles.md §4「Copy → Copy アイコンを一時的に Check へ」。 */
const COPIED_MS = 1500;

/** 直前にコピーしたボタン。Check を戻す timer と一緒に持つ。 */
interface Copied {
  button: HTMLElement;
  timer: number;
}

const resolveAsset = native.assetUrl;

/**
 * 1 セクションぶんの描画。
 *
 * React 19 は dangerouslySetInnerHTML のオブジェクトが別物なら文字列が同じでも innerHTML を
 * 入れ直す。`html` 文字列が変わっていない未編集セクションは、先行セクションの行数増減で
 * `lineOffset` だけが変わっても `innerHTML` を入れ直さないよう `markup` を `html` のみで memo する。
 */
const PreviewSection = memo(function PreviewSection({
  html,
  lineOffset,
}: {
  html: string;
  lineOffset: number;
}) {
  const markup = useMemo(() => ({ __html: html }), [html]);
  return (
    <div
      className="preview-section"
      data-section-line-offset={lineOffset}
      dangerouslySetInnerHTML={markup}
    />
  );
});

export const Preview = memo(function Preview({
  documentKey = "",
  title,
  body,
  frontmatterRaw,
  baseDir,
  typeface,
  copyButtons = false,
  onOpenDocument,
  onToggleTask,
  onRendered,
}: PreviewProps) {
  const fields = useMemo(() => parseFrontmatter(frontmatterRaw).fields, [frontmatterRaw]);

  const [debounced, setDebounced] = useState(() => ({ key: documentKey, body }));
  const lastRendered = useRef({ key: documentKey, body });
  const latestBodyRef = useRef(body);
  const latestKeyRef = useRef(documentKey);
  const immediateFromBodyRef = useRef<string | null>(null);
  latestBodyRef.current = body;
  latestKeyRef.current = documentKey;
  const delay = previewDelayMs(body.length);

  let effectiveBody: string;
  if (
    delay === 0 ||
    lastRendered.current.key !== documentKey ||
    (immediateFromBodyRef.current !== null && body !== immediateFromBodyRef.current)
  ) {
    effectiveBody = body;
    immediateFromBodyRef.current = null;
  } else if (debounced.key === documentKey && debounced.body === body) {
    effectiveBody = body;
  } else {
    effectiveBody = lastRendered.current.body;
  }
  lastRendered.current = { key: documentKey, body: effectiveBody };

  useEffect(() => {
    if (effectiveBody === body) return;
    const timer = window.setTimeout(() => {
      setDebounced({ key: documentKey, body });
    }, delay);
    return () => window.clearTimeout(timer);
  }, [body, delay, documentKey, effectiveBody]);

  // sourceLines は Split の scroll 同期が使う行の対応表（ADR-012）。
  // 画面表示のためだけの印であり、書き出し HTML には付けない。
  const sections = useMemo(
    () =>
      renderMarkdownSections(effectiveBody, {
        baseDir,
        resolveAsset,
        sourceLines: true,
        copyButtons,
      }),
    [effectiveBody, baseDir, copyButtons],
  );

  // 単一セクション時は従来どおり `.preview-body` へ直接描画し、DOM 構造を変えない。
  const singleMarkup = useMemo(
    () => (sections.length === 1 ? { __html: sections[0]!.html } : null),
    [sections],
  );

  useEffect(() => {
    onRendered?.();
  }, [sections, onRendered]);

  // 本文が変わると DOM ごと作り直されるので、Check の状態は React ではなく DOM 属性に持つ。
  // 新しい DOM に data-copied は無く、それで正しい。
  const copied = useRef<Copied | null>(null);

  const copyCode = useCallback((button: HTMLElement) => {
    const code = button.parentElement?.querySelector("code");
    if (!code) return;
    // highlight は fence の最後の改行を残す。貼り付け先に空行を足さない。
    const text = (code.textContent ?? "").replace(/\n$/, "");
    void navigator.clipboard.writeText(text).catch(() => {});

    if (copied.current) {
      window.clearTimeout(copied.current.timer);
      delete copied.current.button.dataset.copied;
    }
    button.dataset.copied = "true";
    copied.current = {
      button,
      timer: window.setTimeout(() => {
        delete button.dataset.copied;
        copied.current = null;
      }, COPIED_MS),
    };
  }, []);

  /**
   * クリックを捌く。
   *
   * - タスクのチェックボックスは本文の `[ ]` を反転させる。dangerouslySetInnerHTML の DOM と
   *   本文がずれないよう preventDefault し、描画時と最新の本文の版を照合したうえで反映する
   * - コードブロックのコピーボタンは本文をクリップボードへ写す
   * - リンクは WebView 内で遷移させない（U-023）
   */
  const onClick = useCallback(
    (event: React.MouseEvent<HTMLElement>) => {
      const target = event.target as HTMLElement;
      if (target instanceof HTMLInputElement && target.type === "checkbox") {
        event.preventDefault();
        const renderedBody = lastRendered.current.body;
        const latestBody = latestBodyRef.current;
        // デバウンス待ちで描画が古い間は古い行番号での誤反転を防ぎ、最新本文で即時再描画する。
        if (renderedBody !== latestBody) {
          setDebounced({ key: latestKeyRef.current, body: latestBody });
          return;
        }
        const line = target.getAttribute(TASK_LINE_ATTR);
        if (line) {
          const offset = Number(
            target.closest<HTMLElement>("[data-section-line-offset]")?.dataset.sectionLineOffset ??
              0,
          );
          immediateFromBodyRef.current = renderedBody;
          onToggleTask(Number(line) + offset, renderedBody);
        }
        return;
      }

      const button = target.closest<HTMLElement>(`button.${COPY_BUTTON_CLASS}`);
      if (button) {
        copyCode(button);
        return;
      }

      const anchor = target.closest("a");
      if (!anchor) return;
      event.preventDefault();

      const kind = anchor.getAttribute("data-link");
      const href = anchor.getAttribute("href") ?? "";

      if (kind === "external") {
        void openExternal(href).catch(() => {});
        return;
      }
      if (kind === "document") {
        onOpenDocument(href);
        return;
      }
      if (kind === "anchor") {
        const id = href.slice(1);
        const target = document.getElementById(id) ?? document.getElementById(`user-content-${id}`);
        target?.scrollIntoView({ behavior: "smooth", block: "start" });
      }
      // blocked は何もしない。
    },
    [copyCode, onOpenDocument, onToggleTask],
  );

  const tags = fields.tags?.filter(Boolean) ?? [];
  const hasMeta = tags.length > 0 || fields.status || fields.created;

  return (
    <article className="preview" data-typeface={typeface} onClick={onClick}>
      {/* 紙面（print.css）はこの header の下に罫を引く。画面では素の block。 */}
      <header className="preview-header">
        <h1 className="preview-title">{title || "Untitled"}</h1>

        {hasMeta ? (
          <div className="preview-meta">
            {tags.length > 0 ? (
              <span className="preview-meta-tags">
                {tags.map((tag, i) => (
                  <span key={tag}>
                    {i > 0 ? <span className="preview-meta-dot">·</span> : null}
                    {tag}
                  </span>
                ))}
              </span>
            ) : null}
            {fields.status ? <span className="preview-meta-status">{fields.status}</span> : null}
            {fields.created ? (
              <span className="preview-meta-created">{fields.created}</span>
            ) : null}
          </div>
        ) : null}
      </header>

      {/* html は rehype-sanitize を通した後のもの（U-023）。 */}
      {singleMarkup ? (
        <div className="preview-body" dangerouslySetInnerHTML={singleMarkup} />
      ) : (
        <div className="preview-body">
          {sections.map((section, index) => (
            <PreviewSection
              key={index}
              html={section.html}
              lineOffset={section.startLine - 1}
            />
          ))}
        </div>
      )}
    </article>
  );
});
