/**
 * タイプライターモード（ADR-034）。入力中の行を編集ペインの縦中央付近に保つ。
 *
 * - キーボードでの入力・削除・カーソル移動・Undo/Redo のときだけ中央へ寄せる。
 *   マウスのクリック（`select.pointer`）と、プログラムからの移動（文書を開いたときの位置の復元・検索）では寄せない
 * - IME の変換中（`input.type.compose`）は寄せない。変換中の文字の位置が跳ねないようにする。
 *   確定（compositionend）のあとに 1 回だけ寄せる
 * - 確定されなかった変換（取り消し）では寄せない。文書の切り替え（view の破棄）や設定の off では予約を捨てる
 * - 最後の行も中央へ来られるよう、本文の下に余白を足す（`editor.css` の `.cm-typewriter`）。文書は変えない
 *
 * スクロールは pane が持つ（ui-spec.md §6）。`scrollIntoView` は祖先のスクロール領域まで辿るので、
 * editor-pane がそのまま動く。
 */

import { Annotation, EditorState, type Extension, type Text, type Transaction } from "@codemirror/state";
import { EditorView, ViewPlugin } from "@codemirror/view";
import { nextFrame, type Schedule } from "./schedule";

/** 中央寄せを足したトランザクションに付く。テストと、自分の dispatch の見分けに使う。 */
export const typewriterCentered = Annotation.define<boolean>();

const KEYBOARD_EVENTS = ["input", "delete", "move", "select", "undo", "redo"];

/** このトランザクションで中央へ寄せるか。 */
export function shouldCenter(tr: Transaction): boolean {
  if (!tr.docChanged && !tr.selection) return false;
  if (tr.isUserEvent("input.type.compose")) return false;
  if (tr.isUserEvent("select.pointer")) return false;
  return KEYBOARD_EVENTS.some((event) => tr.isUserEvent(event));
}

function centerOn(head: number) {
  return EditorView.scrollIntoView(head, { y: "center" });
}

export function typewriter(schedule: Schedule = nextFrame): Extension {
  /**
   * 変換の開始から、確定後の予約が走る（または捨てられる）までの間。
   * compositionend の直後に CodeMirror が確定した文字（取り消しなら削除）を読み込む変更は
   * `input.type.compose` ではない印で来るので、この間は寄せない。寄せるかどうかは予約側で決める。
   */
  const session = { active: false };

  const centerOnInput = EditorState.transactionExtender.of((tr) =>
    !session.active && shouldCenter(tr)
      ? {
          effects: centerOn(tr.newSelection.main.head),
          annotations: typewriterCentered.of(true),
        }
      : null,
  );

  const afterComposition = ViewPlugin.fromClass(
    class {
      /** 変換を始めたときの文書。確定時に同じなら取り消し。 */
      private before: Text | null = null;
      private cancel: (() => void) | null = null;

      constructor(readonly view: EditorView) {}

      start() {
        this.drop();
        session.active = true;
        this.before = this.view.state.doc;
      }

      end() {
        const before = this.before;
        this.before = null;
        this.drop();
        // CodeMirror が確定した文字を読み終えてから比べる。
        this.cancel = schedule(() => {
          this.cancel = null;
          session.active = false;
          const { view } = this;
          if (view.composing) return;
          // 取り消し（Esc など）で文書が変換前と同じなら動かさない。
          if (before && view.state.doc.eq(before)) return;
          view.dispatch({
            effects: centerOn(view.state.selection.main.head),
            annotations: typewriterCentered.of(true),
          });
        });
      }

      private drop() {
        this.cancel?.();
        this.cancel = null;
      }

      destroy() {
        this.drop();
        session.active = false;
      }
    },
    {
      eventHandlers: {
        compositionstart() {
          this.start();
        },
        compositionend() {
          this.end();
        },
      },
    },
  );

  return [
    centerOnInput,
    afterComposition,
    EditorView.editorAttributes.of({ class: "cm-typewriter" }),
  ];
}
