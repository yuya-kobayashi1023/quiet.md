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
 * - 競合では、かたまりごとに「自分 / 外部」を選べる（`selection`。ADR-038 §3）。かたまりの頭の行のボタンと、
 *   `Alt+↑` / `Alt+↓`（前後のかたまり）・`Enter`（切り替え）で選ぶ。選んだ側は文字でも示す（色だけに頼らない）
 *
 * 入口（競合の banner・Command Palette）と決める操作はこの部品の外で作る（ConflictCompare.tsx・HistoryPanel.tsx）。
 */
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { EditorState, RangeSetBuilder, StateEffect, StateField, type Extension } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view";
import {
  LINE_MINE,
  LINE_THEIRS,
  type CompareFold,
  type CompareModel,
} from "@/domain/document/compare-view";
import { stepHunk, type HunkChoice } from "@/domain/document/conflict-diff";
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
  /** 見出し行の右に置く操作（「すべて自分の版」「この版に戻す」など）。閉じるボタンの前に並ぶ。 */
  actions?: ReactNode;
  /** 計算が終わったときに呼ぶ（かたまりの選択に使う）。 */
  onModel?: (model: CompareModel) => void;
  /** 計算できなかったときに呼ぶ。 */
  onFailed?: () => void;
  /** かたまりごとの選択。無ければ選ぶ操作を出さない。 */
  selection?: HunkSelection;
  /** 見出しの下に出す一文（例: 「ファイルが外で再び変更されました。もう一度選んでください。」）。 */
  notice?: string;
  onClose: () => void;
}

export interface HunkSelection {
  /** かたまりの順の選択。長さはかたまりの数。 */
  choices: readonly HunkChoice[];
  /** キーボードで選んでいるかたまり。 */
  current: number | null;
  onToggle: (index: number) => void;
  onCurrent: (index: number | null) => void;
  /** かたまりの頭の行の文言。 */
  labels: HunkLabels;
  /** 選べないとき（戻せない状態の履歴）。ボタンは見せたまま無効にする。 */
  disabled?: boolean;
}

/** 選んでいる側の表示（mine / theirs）と、切り替えるボタン（toTheirs / toMine）の文言。 */
export interface HunkLabels {
  mine: string;
  theirs: string;
  toTheirs: string;
  toMine: string;
}

type Status = { kind: "computing" } | { kind: "ready"; model: CompareModel } | { kind: "failed" };

export default function CompareView({
  mine,
  theirs,
  heading,
  theirsLabel,
  actions,
  onModel,
  onFailed,
  selection,
  notice,
  onClose,
}: CompareViewProps) {
  const root = useRef<HTMLElement | null>(null);
  const host = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  // キーボードで移ったかたまりへ、描き直したあとでフォーカスを移す。
  const focusHunk = useRef(false);
  // 開く前にフォーカスのあった場所（多くは Editor）。描画の前に覚える（隠すとフォーカスが外れるため）。
  const [opener] = useState(() =>
    typeof document === "undefined" ? null : (document.activeElement as HTMLElement | null),
  );
  // 開いた時点の 2 つの版で固定する（ADR-038 §4）。
  const [versions] = useState(() => ({ mine, theirs }));
  const [status, setStatus] = useState<Status>({ kind: "computing" });
  const onModelRef = useRef(onModel);
  onModelRef.current = onModel;
  const onFailedRef = useRef(onFailed);
  onFailedRef.current = onFailed;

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
          onFailedRef.current?.();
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
        extensions: [
          compareExtensions(status.model, theirsLabel, heading),
          hunkField(status.model, (i) => {
            // ボタンは選択が替わると作り直される。押したボタン（Enter のネイティブの click を含む）へフォーカスを戻し、
            // 続く Alt+↑ / Alt+↓・Esc が比べる画面に届くようにする（PR #117 レビュー P2）。
            focusHunk.current = true;
            selectionRef.current?.onCurrent(i);
            selectionRef.current?.onToggle(i);
          }),
        ],
      }),
    });
    viewRef.current = view;
    return () => {
      viewRef.current = null;
      view.destroy();
    };
  }, [status, theirsLabel, heading]);

  const choices = selection?.choices;
  const current = selection?.current ?? null;
  const labels = selection?.labels;
  const disabled = selection?.disabled ?? false;
  useEffect(() => {
    const view = viewRef.current;
    if (!view || status.kind !== "ready" || !choices || !labels || choices.length !== status.model.count) return;
    const line = current != null ? status.model.hunkLines[current] : undefined;
    const effects: StateEffect<unknown>[] = [setHunks.of({ choices, current, labels, disabled })];
    if (line != null && focusHunk.current) {
      effects.push(EditorView.scrollIntoView(view.state.doc.line(line + 1).from, { y: "center" }));
    }
    view.dispatch({ effects });
    if (line != null && focusHunk.current) {
      focusHunk.current = false;
      view.dom.querySelector<HTMLButtonElement>(`.compare-hunk[data-hunk="${current}"] button`)?.focus({ preventScroll: true });
    }
  }, [status, choices, current, labels, disabled]);

  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
    if (!selection || status.kind !== "ready") return;
    if (e.altKey && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      e.preventDefault();
      const next = stepHunk(selection.current, e.key === "ArrowDown" ? 1 : -1, status.model.count);
      focusHunk.current = true;
      selection.onCurrent(next);
      return;
    }
    // かたまりのボタンは自分で切り替える。それ以外の場所の Enter は、選んでいるかたまりを切り替える。
    if (e.key === "Enter" && !e.altKey && !e.ctrlKey && !e.metaKey && selection.current != null) {
      if (selection.disabled || (e.target as HTMLElement).closest("button")) return;
      e.preventDefault();
      focusHunk.current = true;
      selection.onToggle(selection.current);
    }
  };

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
      onKeyDown={whenNotComposing(onKeyDown)}
    >
      <header className="compare-header">
        <h2 className="compare-title">
          {heading}
          <span className="compare-summary">
            {" · "}
            {summary}
          </span>
        </h2>
        {notice ? <p className="compare-notice">{notice}</p> : null}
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

interface HunkState {
  choices: readonly HunkChoice[];
  current: number | null;
  labels: HunkLabels;
  disabled: boolean;
}

const setHunks = StateEffect.define<HunkState>();

/** かたまりの頭に置く、選んだ側の表示と切り替えのボタン。 */
class HunkWidget extends WidgetType {
  constructor(
    readonly index: number,
    readonly choice: HunkChoice,
    readonly current: boolean,
    readonly labels: HunkLabels,
    readonly disabled: boolean,
    readonly toggle: (index: number) => void,
  ) {
    super();
  }
  override eq(other: HunkWidget) {
    return (
      other.index === this.index &&
      other.choice === this.choice &&
      other.current === this.current &&
      other.disabled === this.disabled
    );
  }
  toDOM() {
    const box = document.createElement("div");
    box.className = "compare-hunk";
    box.dataset.hunk = String(this.index);
    box.dataset.choice = this.choice;
    if (this.current) box.dataset.current = "";
    const state = document.createElement("span");
    state.className = "compare-hunk-state";
    state.textContent = this.labels[this.choice];
    const button = document.createElement("button");
    button.type = "button";
    button.className = "compare-hunk-toggle";
    button.textContent = this.choice === "mine" ? this.labels.toTheirs : this.labels.toMine;
    button.disabled = this.disabled;
    button.setAttribute("aria-label", `${this.index + 1} か所目: ${button.textContent}`);
    button.addEventListener("click", () => this.toggle(this.index));
    box.append(state, button);
    return box;
  }
  override ignoreEvent() {
    return true;
  }
}

function hunkField(model: CompareModel, toggle: (index: number) => void): Extension {
  const build = (state: EditorState, hunks: HunkState | null) => {
    const builder = new RangeSetBuilder<Decoration>();
    if (!hunks) return builder.finish();
    const { choices, current, labels, disabled } = hunks;
    model.hunkLines.forEach((line, i) => {
      const at = state.doc.line(line + 1).from;
      builder.add(
        at,
        at,
        Decoration.widget({
          block: true,
          side: -1,
          widget: new HunkWidget(i, choices[i] ?? "mine", current === i, labels, disabled, toggle),
        }),
      );
    });
    return builder.finish();
  };
  return StateField.define<DecorationSet>({
    create: (state) => build(state, null),
    update(value, tr) {
      for (const e of tr.effects) if (e.is(setHunks)) return build(tr.state, e.value);
      return value;
    },
    provide: (field) => EditorView.decorations.from(field),
  });
}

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
