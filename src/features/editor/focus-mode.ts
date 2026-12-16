/**
 * フォーカスモード（ADR-034）。執筆中の単位以外の行を薄く表示する。
 *
 * - 表示だけの機能。行に class を付けるだけで、文書は変えない
 * - IME の変換中（`view.composing`）は薄める範囲を作り直さない。既存の装飾を変更に沿って
 *   ずらすだけにして、変換中の行の DOM に触らない。確定（compositionend）のあとに 1 回作り直す
 * - 色は `editor.css` の `.cm-focus-dim`（`--text-subtle`。全配色で 4.5:1 以上）
 */

import { type Extension, type Range } from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";
import {
  Decoration,
  EditorView,
  ViewPlugin,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";
import { dimmedLineStarts } from "@/domain/document/focus-mode";
import { nextFrame, type Schedule } from "./schedule";

export const FOCUS_DIM_CLASS = "cm-focus-dim";
const dim = Decoration.line({ class: FOCUS_DIM_CLASS });

function build(view: EditorView): DecorationSet {
  const { state } = view;
  const tree = syntaxTree(state);
  const parts: Range<Decoration>[] = [];
  for (const area of view.visibleRanges) {
    for (const from of dimmedLineStarts(tree, state.doc, state.selection.ranges, area)) {
      // 隣り合う表示範囲が同じ行を共有しても、二重に付けない。
      if (parts.length > 0 && parts[parts.length - 1]!.from === from) continue;
      parts.push(dim.range(from));
    }
  }
  return Decoration.set(parts, true);
}

export function focusMode(schedule: Schedule = nextFrame): Extension {
  const plugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      /** 変換中に作り直しを見送ったか。確定後に 1 回だけ作り直す。 */
      stale = false;
      private cancel: (() => void) | null = null;

      constructor(readonly view: EditorView) {
        this.decorations = build(view);
      }

      update(update: ViewUpdate) {
        const composing =
          update.view.composing ||
          update.transactions.some((tr) => tr.isUserEvent("input.type.compose"));
        if (composing) {
          this.decorations = this.decorations.map(update.changes);
          if (update.docChanged || update.selectionSet) this.stale = true;
          return;
        }
        if (
          this.stale ||
          update.docChanged ||
          update.selectionSet ||
          update.viewportChanged ||
          syntaxTree(update.startState) !== syntaxTree(update.state)
        ) {
          this.stale = false;
          this.decorations = build(update.view);
        }
      }

      /** 確定後の作り直しを予約する。CodeMirror が確定した文字を読み終えてから走らせる。 */
      refreshAfterComposition() {
        this.cancel?.();
        this.cancel = schedule(() => {
          this.cancel = null;
          if (!this.stale || this.view.composing) return;
          // 空の dispatch で update を起こす。文書・選択は変えない。
          this.view.dispatch({});
        });
      }

      /** 文書の切り替え・設定の off で破棄されたら、予約を取り消す。 */
      destroy() {
        this.cancel?.();
        this.cancel = null;
      }
    },
    {
      decorations: (value) => value.decorations,
      eventHandlers: {
        compositionend() {
          this.refreshAfterComposition();
        },
      },
    },
  );
  return [plugin, EditorView.editorAttributes.of({ class: "cm-focus-mode" })];
}
