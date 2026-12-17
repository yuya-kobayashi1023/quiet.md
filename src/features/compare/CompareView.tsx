/**
 * 比べる画面（ADR-038 §2、ADR-037 §4）。
 *
 * - Editor の場所（`.workspace`）を一時的に置き換える。下の Editor / Preview は外さず、覆って `inert` にするだけなので、
 *   閉じたときにモード・スクロール位置・カーソル位置がそのまま戻る（AC-R-5）。Sidebar には触らない
 * - 読み取り専用。文字は選んでコピーできる
 * - 自分の版を基準にした 1 列。違う行は背景色に加えて `−` / `+` と「外部」などのラベルで示す（色だけに頼らない）
 * - 差分の計算は Worker（使えなければ 1 フレーム描いてから）。見出し行を先に出し、計算中も入力を止めない
 * - 出入りの動きは小さな位置の移動だけで、全画面のフェードは使わない。reduced motion では動かない（AC-R-8）
 *
 * 入口（競合の banner・Command Palette）はこの部品の外で作る（PR5 / PR6）。
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { EditorState, RangeSetBuilder, StateEffect, StateField, type Extension } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view";
import {
  LINE_MINE,
  LINE_THEIRS,
  type CompareFold,
  type CompareModel,
} from "@/domain/document/compare-view";
import { whenNotComposing } from "@/ui/ime";
import { computeCompare } from "./compute-compare";
import "./compare.css";

export interface CompareViewProps {
  /** 基準にする版（競合なら自分の本文、履歴なら今の内容）。開いた時点の値で固定する。 */
  mine: string;
  /** 比べる版（競合なら外部の版、履歴なら選んだ版）。 */
  theirs: string;
  /** 見出し（例: 「外部の版との差分」）。 */
  heading: string;
  /** `theirs` の行に付けるラベル（例: 「外部」「この版」）。 */
  theirsLabel: string;
  /** 見出し行の右に置く操作（PR5 / PR6 で「すべて自分の版」などを足す）。閉じるボタンの前に並ぶ。 */
  actions?: ReactNode;
  /** 計算が終わったときに呼ぶ（PR5 でかたまりの選択に使う）。 */
  onModel?: (model: CompareModel) => void;
  onClose: () => void;
}

type Status = { kind: "computing" } | { kind: "ready"; model: CompareModel } | { kind: "failed" };

export default function CompareView({
  mine,
  theirs,
  heading,
  theirsLabel,
  actions,
  onModel,
  onClose,
}: CompareViewProps) {
  const root = useRef<HTMLElement | null>(null);
  const host = useRef<HTMLDivElement | null>(null);
  // 開く前にフォーカスのあった場所（多くは Editor）。描画の前に覚える（隠すとフォーカスが外れるため）。
  const [opener] = useState(() =>
    typeof document === "undefined" ? null : (document.activeElement as HTMLElement | null),
  );
  // 開いた時点の 2 つの版で固定する（ADR-038 §4）。
  const [versions] = useState(() => ({ mine, theirs }));
  const [status, setStatus] = useState<Status>({ kind: "computing" });
  const onModelRef = useRef(onModel);
  onModelRef.current = onModel;

  // 下の画面を隠し、閉じたら元へ戻す。フォーカスも開く前の場所へ返す（AC-R-5）。
  useLayoutEffect(() => {
    const workspace = root.current?.closest<HTMLElement>(".workspace");
    // 下の pane のスクロール位置。比べている間に何かが動かしても（同期スクロールなど）、閉じたら元の位置へ戻す。
    const panes = [...(workspace?.querySelectorAll<HTMLElement>(":scope > .pane") ?? [])].map(
      (el) => [el, el.scrollTop] as const,
    );
    const restoreScroll = () => {
      for (const [el, top] of panes) if (el.isConnected) el.scrollTop = top;
    };
    workspace?.setAttribute("data-comparing", "");
    // 下の pane はフォーカス・支援技術・ポインタから外す（見た目は比べる画面が覆う）。
    for (const [el] of panes) el.inert = true;
    root.current?.focus({ preventScroll: true });
    return () => {
      workspace?.removeAttribute("data-comparing");
      for (const [el] of panes) el.inert = false;
      restoreScroll();
      // フォーカスは次のフレームで返す。すぐ開き直されたとき（React の StrictMode の付け直しを含む）に
      // Editor へフォーカスを返すと、比べる画面の下で Editor がカーソルの位置へスクロールしてしまう。
      requestAnimationFrame(() => {
        if (workspace?.hasAttribute("data-comparing")) return;
        if (opener?.isConnected) opener.focus({ preventScroll: true });
        restoreScroll();
        requestAnimationFrame(() => requestAnimationFrame(restoreScroll));
      });
    };
  }, [opener]);

  useEffect(() => {
    const abort = new AbortController();
    computeCompare(versions.mine, versions.theirs, abort.signal).then(
      (model) => {
        setStatus({ kind: "ready", model });
        onModelRef.current?.(model);
      },
      (error: unknown) => {
        if (!abort.signal.aborted) {
          console.error(error);
          setStatus({ kind: "failed" });
        }
      },
    );
    return () => abort.abort();
  }, [versions]);

  useEffect(() => {
    if (status.kind !== "ready" || !host.current) return;
    const view = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: status.model.text,
        extensions: compareExtensions(status.model, theirsLabel, heading),
      }),
    });
    return () => view.destroy();
  }, [status, theirsLabel, heading]);

  const summary =
    status.kind === "computing"
      ? "差分を計算しています…"
      : status.kind === "failed"
        ? "差分を計算できませんでした"
        : status.model.count === 0
          ? "違いはありません"
          : `${status.model.count} か所${status.model.precise ? "" : "（大まかな差分）"}`;

  return (
    <section
      ref={root}
      className="compare"
      role="region"
      aria-label={heading}
      tabIndex={-1}
      onKeyDown={whenNotComposing((e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
      })}
    >
      <header className="compare-header">
        <h2 className="compare-title">
          {heading}
          <span className="compare-summary">
            {" · "}
            {summary}
          </span>
        </h2>
        <div className="compare-actions">
          {actions}
          <button type="button" className="compare-close" onClick={onClose}>
            閉じる（Esc）
          </button>
        </div>
      </header>
      <div className="compare-body" ref={host} data-status={status.kind} />
    </section>
  );
}

// ---- CodeMirror の表示 ----

const unfold = StateEffect.define<number>();

class FoldWidget extends WidgetType {
  constructor(readonly fromLine: number, readonly lines: number) {
    super();
  }
  override eq(other: FoldWidget) {
    return other.fromLine === this.fromLine && other.lines === this.lines;
  }
  toDOM(view: EditorView) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "compare-fold";
    button.textContent = `同じ内容の ${this.lines} 行`;
    button.setAttribute("aria-label", `同じ内容の ${this.lines} 行を表示する`);
    button.addEventListener("click", () => view.dispatch({ effects: unfold.of(this.fromLine) }));
    return button;
  }
  override ignoreEvent() {
    return false;
  }
}

function foldDecorations(state: EditorState, folds: readonly CompareFold[]): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  for (const fold of folds) {
    const from = state.doc.line(fold.fromLine + 1).from;
    const to = state.doc.line(fold.toLine).to;
    builder.add(
      from,
      to,
      Decoration.replace({ block: true, widget: new FoldWidget(fold.fromLine, fold.toLine - fold.fromLine) }),
    );
  }
  return builder.finish();
}

function compareExtensions(model: CompareModel, theirsLabel: string, heading: string): Extension {
  const foldField = StateField.define<{ folds: readonly CompareFold[]; deco: DecorationSet }>({
    create: (state) => ({ folds: model.folds, deco: foldDecorations(state, model.folds) }),
    update(value, tr) {
      const opened = tr.effects.filter((e) => e.is(unfold)).map((e) => e.value as number);
      if (opened.length === 0) return value;
      const folds = value.folds.filter((f) => !opened.includes(f.fromLine));
      return { folds, deco: foldDecorations(tr.state, folds) };
    },
    provide: (field) => EditorView.decorations.from(field, (value) => value.deco),
  });

  return [
    EditorState.readOnly.of(true),
    EditorView.editable.of(false),
    EditorView.lineWrapping,
    EditorView.contentAttributes.of({ "aria-label": heading, "aria-readonly": "true" }),
    EditorView.decorations.of(staticDecorations(model, theirsLabel)),
    foldField,
  ];
}

function staticDecorations(model: CompareModel, theirsLabel: string): DecorationSet {
  const mineLine = Decoration.line({ class: "compare-line compare-line--mine", attributes: { "data-sign": "−" } });
  const theirsLine = Decoration.line({
    class: "compare-line compare-line--theirs",
    attributes: { "data-sign": "+", "data-label": theirsLabel },
  });
  const mineMark = Decoration.mark({ class: "compare-mark compare-mark--mine" });
  const theirsMark = Decoration.mark({ class: "compare-mark compare-mark--theirs" });

  // 行の飾りと文字の飾りを、位置の順に 1 つの集合へ入れる（RangeSetBuilder は順序を求める）。
  // 5 MB の本文を split("\n") で全行の文字列配列へ複製せず、改行位置だけを走査する。
  const ranges: { from: number; to: number; deco: Decoration }[] = [];
  let offset = 0;
  for (let i = 0; i < model.kinds.length; i += 1) {
    const kind = model.kinds[i];
    if (kind === LINE_MINE) ranges.push({ from: offset, to: offset, deco: mineLine });
    else if (kind === LINE_THEIRS) ranges.push({ from: offset, to: offset, deco: theirsLine });
    const nextNewline = model.text.indexOf("\n", offset);
    if (nextNewline < 0) break;
    offset = nextNewline + 1;
  }
  for (const mark of model.marks) {
    // 改行だけの違いは文字の飾りにしない（行の飾りで示す）。
    if (mark.to <= mark.from || (mark.to - mark.from === 1 && model.text.charCodeAt(mark.from) === 10)) continue;
    ranges.push({ from: mark.from, to: mark.to, deco: mark.side === "mine" ? mineMark : theirsMark });
  }
  ranges.sort((a, b) => a.from - b.from || a.deco.startSide - b.deco.startSide);
  const builder = new RangeSetBuilder<Decoration>();
  for (const r of ranges) builder.add(r.from, r.to, r.deco);
  return builder.finish();
}
