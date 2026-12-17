/**
 * Find in document（U-025）。
 *
 * - Editor pane の右上に、開いている間だけ存在する
 * - Esc で閉じる
 * - Replace は MVP 外。ただし後続で足す前提でレイアウトを確保しておく
 * - Command Palette とは別物（Ctrl+K はコマンド、Ctrl+F は現在文書）
 *
 * CodeMirror の標準 search panel は使わない。Design system から浮くため。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { EditorView } from "@codemirror/view";
import { findMatches } from "@/domain/document/find";
import { EditorSelection } from "@codemirror/state";
import { ArrowDownIcon, ArrowUpIcon } from "@/ui/components/deferred-icons";
import { CloseIcon } from "@/ui/components/icons";
import { whenNotComposing } from "@/ui/ime";
import "./find.css";

interface FindBarProps {
  view: EditorView | null;
  /** 開いた時点で入れておく検索語。本文の右クリックから渡ってくる（ADR-025 §2）。 */
  initialQuery?: string;
  focusRequest?: object;
  onClose: () => void;
}

export function FindBar({ view, initialQuery = "", focusRequest, onClose }: FindBarProps) {
  const [query, setQuery] = useState(initialQuery);
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [current, setCurrent] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const doc = view?.state.doc;
  const matches = useMemo(
    () => findMatches(doc?.toString() ?? "", query, caseSensitive),
    [doc, query, caseSensitive],
  );

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [focusRequest]);

  useEffect(() => {
    setCurrent(0);
  }, [query, caseSensitive, doc]);

  const goTo = useCallback(
    (index: number) => {
      const match = matches[index];
      if (!match || !view || view.state.doc !== doc || view.hasFocus) return;
      view.dispatch({
        selection: EditorSelection.single(match.from, match.to),
        effects: EditorView.scrollIntoView(match.from, { y: "center" }),
      });
    },
    [matches, view, doc],
  );

  useEffect(() => {
    if (matches.length > 0) goTo(current);
  }, [current, matches, goTo]);

  const step = (delta: number) => {
    if (matches.length === 0) return;
    setCurrent((prev) => (prev + delta + matches.length) % matches.length);
  };

  return (
    <div
      className="find-anchor"
      role="search"
      onKeyDown={whenNotComposing((e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          onClose();
        }
      })}
    >
      <div className="find-bar">
        <input
          ref={inputRef}
          className="find-input"
          placeholder="この文書内を検索"
          aria-label="この文書内を検索"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          // IME 変換中の Enter / Escape は横取りしない（ui/ime.ts）。
          onKeyDown={whenNotComposing((e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              step(e.shiftKey ? -1 : 1);
            }
          })}
        />

        <span className="find-count" aria-live="polite">
          {query ? (matches.length === 0 ? "0件" : `${current + 1}/${matches.length}`) : ""}
        </span>

        <button
          type="button"
          className="find-btn"
          aria-label="前へ"
          title="前へ (Shift+Enter)"
          onClick={() => step(-1)}
        >
          <ArrowUpIcon />
        </button>
        <button
          type="button"
          className="find-btn"
          aria-label="次へ"
          title="次へ (Enter)"
          onClick={() => step(1)}
        >
          <ArrowDownIcon />
        </button>
        <button
          type="button"
          className={`find-btn find-toggle${caseSensitive ? " is-active" : ""}`}
          aria-pressed={caseSensitive}
          aria-label="大文字と小文字を区別"
          title="大文字と小文字を区別"
          onClick={() => setCaseSensitive((v) => !v)}
        >
          Aa
        </button>
        <button type="button" className="find-btn" aria-label="閉じる" onClick={onClose}>
          <CloseIcon />
        </button>
      </div>
    </div>
  );
}
