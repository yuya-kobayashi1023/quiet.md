/**
 * 外部変更の読み直しの前後で、カーソル・選択・スクロール位置を引き継ぐ（ADR-033）。
 *
 * 読み直しは `loadId` を key に Editor を作り直す（AUTO-058）。古い Editor へ本文を
 * 流し込まないので、読み直し後の入力が古い本文から作られることはない。
 * ここで引き継ぐのは位置だけで、本文は新しい Editor が持つものを正とする。
 *
 * 1. 古い Editor を破棄する直前に、本文・選択・フォーカス・pane の scroll を写し取る
 * 2. 新しい Editor が立ち上がったら、選択を新しい本文へ写して dispatch する
 *    （selection だけの transaction なので onChange は呼ばれず、dirty にもならない）
 */

import { EditorSelection } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { mapRangesAcrossReload, type CarriedRange } from "@/domain/document/reload-position";

export interface ReloadCarry {
  /** 引き継ぎ先の文書。違う文書の Editor には使わない。 */
  path: string;
  /** 引き継ぎ先の読込（`loadId`）。この読込で作られた Editor にだけ使う。 */
  loadId: number;
  /** 読み直す前に Editor が持っていた本文。 */
  text: string;
  ranges: CarriedRange[];
  mainIndex: number;
  focused: boolean;
  scrollTop: number;
}

export function captureReloadCarry(
  view: EditorView,
  target: { path: string; loadId: number; scrollTop: number },
): ReloadCarry {
  const { selection, doc } = view.state;
  return {
    ...target,
    text: doc.toString(),
    ranges: selection.ranges.map(({ anchor, head }) => ({ anchor, head })),
    mainIndex: selection.mainIndex,
    focused: view.hasFocus,
  };
}

/**
 * 新しい Editor へ位置を戻す。
 *
 * scroll は Editor の外側の pane が持つ（Editor 内部に二重スクロールを作らない）。
 * 作り直しの間に中身が一瞬消えて pane の scroll が丸められることがあるので、
 * 写し取った値を入れ直す。CodeMirror の初回計測のあとにもう一度入れ直す。
 */
export function applyReloadCarry(
  view: EditorView,
  carry: ReloadCarry,
  scroller: HTMLElement | null,
): void {
  const ranges = mapRangesAcrossReload(carry.text, view.state.doc.toString(), carry.ranges);
  view.dispatch({
    selection: EditorSelection.create(
      ranges.map(({ anchor, head }) => EditorSelection.range(anchor, head)),
      Math.min(carry.mainIndex, ranges.length - 1),
    ),
  });
  if (carry.focused) view.focus();
  if (!scroller) return;
  scroller.scrollTop = carry.scrollTop;
  requestAnimationFrame(() => {
    if (!view.dom.isConnected) return;
    scroller.scrollTop = carry.scrollTop;
  });
}
