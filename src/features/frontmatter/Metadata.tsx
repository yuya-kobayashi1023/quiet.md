/**
 * Metadata（YAML Front Matter）。
 *
 * ADR-002 / frontmatter.md:
 * - 通常は `Metadata · N fields` の 1 行だけ
 * - Expand で Fields / Raw を切替
 * - 独立 Card にしない。強い背景面を作らない
 * - Front Matter がなければ summary 自体を出さない（U-018）
 * - Invalid YAML でも入力を消さない。Fields sync だけ止める（U-017）
 *
 * `title` は Metadata の 1 項目にすぎない。画面上部の Title UI とは連動しない（U-020）。
 */

import { memo, useEffect, useMemo, useRef, useState } from "react";
import { parseFrontmatter, patchField } from "@/domain/document/frontmatter";
import { replaceFrontmatter } from "@/domain/document/frontmatter-edit";
import { documentService } from "@/services/document-service";
import { ChevronDownIcon } from "@/ui/components/icons";
import "./metadata.css";

interface MetadataProps {
  compact?: boolean;
  /** Front Matter のフェンス内 YAML。無ければ null。 */
  raw: string | null;
}

/** Fields / Raw での変更を文書に入れる。本文には触れない。起動時のコードに置かないよう、ここで持つ（G-010）。 */
function onChangeRaw(nextRaw: string): void {
  const current = documentService.session?.text;
  if (current != null) documentService.edit(replaceFrontmatter(current, nextRaw));
}

type Mode = "fields" | "raw";

export const Metadata = memo(function Metadata({ raw, compact }: MetadataProps) {
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<Mode>("fields");
  const rawRef = useRef<HTMLTextAreaElement>(null);

  const parsed = useMemo(() => parseFrontmatter(raw), [raw]);

  // Fields は最後に valid だった値を出す（frontmatter.md §8）。
  const lastValid = useRef(parsed);
  if (!parsed.error) lastValid.current = parsed;
  const fields = parsed.error ? lastValid.current.fields : parsed.fields;

  useEffect(() => {
    if (mode !== "raw") return;
    const el = rawRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [mode, raw]);

  // Front Matter がない文書では何も描かない（U-018）。
  if (raw == null) return null;

  const setField = (key: string, value: string | string[]) => {
    const nextRaw = patchField(raw, key, value);
    if (nextRaw === raw) return;
    onChangeRaw(nextRaw);
  };

  const setRaw = (nextRaw: string) => {
    onChangeRaw(nextRaw);
  };

  return (
    <section className={`metadata${open ? " is-open" : ""}`}>
      <button
        type="button"
        className="metadata-summary"
        aria-label="メタデータ"
        aria-expanded={open}
        aria-controls="metadata-panel"
        onClick={() => setOpen((v) => !v)}
      >
        {compact && !parsed.error && (fields.tags?.length || fields.status || fields.created) ? (
          <span className="metadata-chips">
            {fields.tags?.length ? <span>＃ {fields.tags.join(" · ")}</span> : null}
            {fields.status && <span>◌ {fields.status}</span>}
            {fields.created && <time>{fields.created}</time>}
          </span>
        ) : (
          <span>メタデータ<span className="metadata-count"> · {parsed.error ? "—" : `${lastValid.current.fieldCount} 項目`}</span></span>
        )}
        {parsed.error ? <span className="metadata-invalid">YAML エラー</span> : null}
        <ChevronDownIcon className="metadata-chevron" />
      </button>

      {open ? (
        <div className="metadata-panel" id="metadata-panel">
          <div className="metadata-modes" role="tablist" aria-label="Front matter view">
            <button
              type="button"
              role="tab"
              aria-selected={mode === "fields"}
              className={mode === "fields" ? "is-active" : ""}
              onClick={() => setMode("fields")}
            >
              Fields
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "raw"}
              className={mode === "raw" ? "is-active" : ""}
              onClick={() => setMode("raw")}
            >
              Raw
            </button>
          </div>

          {mode === "fields" ? (
            <div className="metadata-fields">
              {parsed.error ? (
                <p className="metadata-error" role="alert">
                  YAML を解析できないため、Fields の同期を止めています。Raw で修正してください。
                </p>
              ) : null}
              <label className="metadata-field">
                <span className="metadata-key">title</span>
                <input
                  className="metadata-input"
                  value={fields.title ?? ""}
                  disabled={Boolean(parsed.error)}
                  onChange={(e) => setField("title", e.target.value)}
                />
              </label>
              <label className="metadata-field">
                <span className="metadata-key">tags</span>
                <input
                  className="metadata-input"
                  value={(fields.tags ?? []).join(", ")}
                  disabled={Boolean(parsed.error)}
                  onChange={(e) =>
                    setField(
                      "tags",
                      e.target.value
                        .split(",")
                        .map((t) => t.trim())
                        .filter(Boolean),
                    )
                  }
                />
              </label>
              <label className="metadata-field">
                <span className="metadata-key">status</span>
                <input
                  className="metadata-input"
                  value={fields.status ?? ""}
                  disabled={Boolean(parsed.error)}
                  onChange={(e) => setField("status", e.target.value)}
                />
              </label>
              <label className="metadata-field">
                <span className="metadata-key">created</span>
                <input
                  className="metadata-input"
                  value={fields.created ?? ""}
                  disabled={Boolean(parsed.error)}
                  onChange={(e) => setField("created", e.target.value)}
                />
              </label>
            </div>
          ) : (
            <div className="metadata-raw">
              <textarea
                ref={rawRef}
                className="metadata-raw-input"
                spellCheck={false}
                aria-label="YAML front matter"
                value={raw}
                onChange={(e) => setRaw(e.target.value)}
              />
              {parsed.error ? (
                <p className="metadata-error" role="alert">{parsed.error}</p>
              ) : null}
            </div>
          )}
        </div>
      ) : null}
    </section>
  );
});
