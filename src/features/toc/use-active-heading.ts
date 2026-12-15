import { useLayoutEffect, useState, type RefObject } from "react";
import type { EditorView } from "@codemirror/view";
import { HEADING_ID_PREFIX, type Heading } from "@/domain/document/markdown";
import type { ViewMode } from "@/services/settings-service";

/** Split の同期位置と同じ場所に見出しを揃える（ADR-012）。 */
export const HEADING_MARGIN = 72;

/** 仮想描画で画面外の行に DOM がなくても、CodeMirror の高さ情報で移動できる。 */
function editorHeadingTop(view: EditorView, offset: number): number {
  return view.documentTop + view.lineBlockAt(Math.min(offset, view.state.doc.length)).top;
}

interface Options {
  headings: Heading[];
  mode: ViewMode;
  editorPane: RefObject<HTMLElement | null>;
  previewPane: RefObject<HTMLElement | null>;
  editorView: RefObject<EditorView | null>;
}

/** 目次が開いている間だけ、表示位置を追う。Split は編集面を基準にする。 */
export function useActiveHeading({ headings, mode, editorPane, previewPane, editorView }: Options) {
  const [active, setActive] = useState<number | null>(null);

  useLayoutEffect(() => {
    const read = mode === "read";
    const pane = read ? previewPane.current : editorPane.current;
    if (!pane || !headings.length) {
      setActive(null);
      return;
    }
    const measure = () => {
      const view = editorView.current;
      const edge = pane.getBoundingClientRect().top + HEADING_MARGIN + 1;
      if (pane.scrollTop > 0 && pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 1) {
        setActive(headings.length - 1);
        return;
      }
      // ペイン上部を通過した最後の見出し。長文でも全要素を毎回測らない。
      let low = 0;
      let high = headings.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        const heading = headings[mid]!;
        const top = read
          ? document.getElementById(HEADING_ID_PREFIX + heading.id)?.getBoundingClientRect().top
          : view && editorHeadingTop(view, heading.offset);
        if (top != null && top <= edge) low = mid + 1;
        else high = mid;
      }
      setActive(Math.max(0, low - 1));
    };
    measure();
    let frame = 0;
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        measure();
      });
    };
    const observer = new ResizeObserver(schedule);
    observer.observe(pane);
    pane.addEventListener("scroll", schedule, { passive: true });
    pane.addEventListener("load", schedule, true);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      pane.removeEventListener("scroll", schedule);
      pane.removeEventListener("load", schedule, true);
    };
  }, [headings, mode, editorPane, previewPane, editorView]);

  return headings.length ? active : -1;
}
