import {
  StateEffect,
  StateField,
  type EditorState,
  type Extension,
  type Range,
} from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";
import { Decoration, EditorView, type DecorationSet } from "@codemirror/view";
import { editingRanges, type Span } from "@/domain/document/live-markdown";
import { renderMarkdown } from "@/domain/document/markdown";
import { openExternal } from "@/services/native-bridge/deferred";
import { LiveBlock, LiveTask } from "./live-widgets";
import { showTableResult, type OpenTable } from "./table-edit";
import "./live.css";

export interface LiveOptions {
  openTable?: OpenTable;
  baseDir: string;
  openDocument: (href: string) => void;
}

const focus = StateEffect.define<boolean>();
const windowChanged = StateEffect.define<Span>();
const composingChanged = StateEffect.define<boolean>();
const BUFFER = 10000;
const hidden = Decoration.replace({});

let liveDecorateCount = 0;

/** テスト・回帰ガード用: Mist Live の装飾再構築回数を返す。 */
export function getLiveDecorateCount(): number {
  return liveDecorateCount;
}

/** テスト・回帰ガード用: Mist Live の装飾再構築カウンタを初期化する。 */
export function resetLiveDecorateCount(): void {
  liveDecorateCount = 0;
}

function decorate(state: EditorState, area: Span, focused: boolean, options: LiveOptions) {
  liveDecorateCount++;
  const { doc, selection } = state;
  const tree = syntaxTree(state);
  const ranges = editingRanges(
    tree,
    doc,
    selection.ranges.filter((r) => focused || !r.empty),
  );
  const active = (from: number, to: number) => ranges.some((r) => r.from <= to && from <= r.to);
  const parts: Range<Decoration>[] = [];
  const lineClass = (from: number, name: string) =>
    parts.push(Decoration.line({ class: name }).range(from));
  const mark = (from: number, to: number, name: string) => {
    if (from < to) parts.push(Decoration.mark({ class: name }).range(from, to));
  };
  const hide = (from: number, to: number) => {
    if (from < to) parts.push(hidden.range(from, to));
  };
  const endLine = doc.lineAt(area.to).number;
  for (let n = doc.lineAt(area.from).number; n <= endLine; n++) {
    const line = doc.line(n);
    if (line.length === 0) lineClass(line.from, "live-gap");
  }
  const eachLine = (from: number, to: number, name: string) => {
    const first = doc.lineAt(Math.max(area.from, from)).number;
    const last = doc.lineAt(Math.min(area.to, to)).number;
    for (let n = first; n <= last; n++) lineClass(doc.line(n).from, name);
  };
  for (const range of ranges) {
    if (range.to >= area.from && range.from <= area.to && selection.main.empty) {
      eachLine(range.from, range.to, "live-active");
    }
  }

  tree.iterate({
    ...area,
    enter(ref) {
      const { from, to, name } = ref;
      if (name === "Document") return;
      const editing = active(from, to);
      const heading = /^(?:ATX|Setext)Heading([1-6])$/.exec(name);
      if (heading) {
        lineClass(doc.lineAt(from).from, "live-heading live-h" + heading[1]);
      } else if (name === "HeaderMark" || name === "QuoteMark") {
        const line = doc.lineAt(from);
        const prefix = from === line.from;
        const end = to + (prefix && /^[ \t]/.test(state.sliceDoc(to, to + 1)) ? 1 : 0);
        if (name === "QuoteMark" && prefix) lineClass(line.from, "live-quote");
        if (!editing) {
          // Setext 見出しの下線は改行ごと畳む。
          const setext = name === "HeaderMark" && ref.node.parent?.name.startsWith("Setext");
          hide(setext ? line.from - 1 : from, end);
        } else if (prefix && !ref.node.parent?.name.startsWith("Setext")) {
          parts.push(
            Decoration.mark({
              class: "live-prefix",
              attributes: {
                style: `margin-left: -${Math.min(5, end - from)}ch`,
              },
            }).range(from, end),
          );
        }
      } else if (
        name === "Image" ||
        name === "Table" ||
        name === "HorizontalRule" ||
        name === "FencedCode" ||
        name === "CodeBlock"
      ) {
        const image = name === "Image";
        // 引用・リストの内側は単独で解釈すると接頭辞を誤読する。巨大なコードも原文表示。
        if (!editing && (image || ref.node.parent?.name === "Document") && to - from < 50000) {
          const widget = new LiveBlock(
            state.sliceDoc(from, to),
            options.baseDir,
            image,
            name === "Table" ? options.openTable : undefined,
          );
          parts.push(Decoration.replace({ widget }).range(from, to));
        } else if (!image) {
          eachLine(from, to, "live-source");
        }
        return false;
      } else if (name === "TaskMarker") {
        const done = state.sliceDoc(from + 1, to - 1) !== " ";
        lineClass(doc.lineAt(from).from, done ? "live-item live-done" : "live-item");
        if (!editing) {
          const listMark = ref.node.parent?.parent?.getChild("ListMark");
          if (listMark) hide(listMark.from, from);
          parts.push(Decoration.replace({ widget: new LiveTask(done) }).range(from, to));
        }
      } else if (name === "ListMark" && !editing && ref.node.parent?.parent?.name === "BulletList") {
        if (!ref.node.parent.getChild("Task")) mark(from, to, "live-bullet");
      } else if (name === "InlineCode") {
        mark(from, to, "live-code");
      } else if (name === "Link" || name === "Autolink") {
        const marks = ref.node.getChildren("LinkMark");
        const [open, close] = marks;
        if (open && close && open.to < close.from && (name === "Autolink" || ref.node.getChild("URL"))) {
          if (!editing) {
            hide(from, open.to);
            hide(close.from, to);
          }
          parts.push(
            Decoration.mark({
              class: "live-link",
              attributes: {
                "data-live-link": state.sliceDoc(from, to),
                title: "Ctrl / ⌘ + クリックで開く",
              },
            }).range(open.to, close.from),
          );
        }
      } else if (
        !editing &&
        (name === "EmphasisMark" || name === "StrikethroughMark" || name === "CodeMark")
      ) {
        hide(from, to);
      } else if (!editing && name === "Escape") {
        hide(from, from + 1);
      }
    },
  });
  return Decoration.set(parts, true);
}

interface LiveState {
  area: Span;
  focused: boolean;
  composing: boolean;
  showingResult: boolean;
  decorations: DecorationSet;
}

/**
 * 改行をまたぐ置換は CodeMirror のレイアウト計算より前に渡す必要がある。
 * StateField で持ち、長い文書では表示範囲の前後だけを構文木から取り出す。
 */
export function liveMarkdown(options: LiveOptions): Extension {
  const field = StateField.define<LiveState>({
    create(state) {
      const area = { from: 0, to: Math.min(state.doc.length, BUFFER * 2) };
      return {
        area,
        focused: false,
        composing: false,
        showingResult: false,
        decorations: decorate(state, area, false, options),
      };
    },
    update(prev, tr) {
      let { area, focused, composing } = prev;
      let showingResult = prev.showingResult && !tr.docChanged && !tr.selection;
      for (const effect of tr.effects) {
        if (effect.is(showTableResult)) showingResult = true;
        if (effect.is(focus)) focused = effect.value;
        if (effect.is(windowChanged)) area = effect.value;
        if (effect.is(composingChanged)) composing = effect.value;
      }

      if (tr.docChanged) {
        area = {
          from: Math.min(area.from, tr.newDoc.length),
          to: Math.min(tr.newDoc.length, Math.max(area.to, area.from + BUFFER * 2)),
        };
      }

      // IME 変換中は既存装飾を位置写像するだけで留め、変換確定時にまとめて再構築する。
      // 変換中の段落はすでに editingRanges で原文展開されているため、表示が崩れない。
      if (composing || (tr.docChanged && tr.isUserEvent("input.type.compose"))) {
        return {
          area,
          focused,
          composing,
          showingResult,
          decorations: tr.docChanged ? prev.decorations.map(tr.changes) : prev.decorations,
        };
      }

      if (
        focused === prev.focused &&
        composing === prev.composing &&
        showingResult === prev.showingResult &&
        area === prev.area &&
        !tr.docChanged &&
        syntaxTree(tr.startState) === syntaxTree(tr.state)
      ) {
        if (!tr.selection) return prev;
        // 同じ行の中でカーソルだけ動かした時は行・ウィジェットの再構築が不要。
        const before = tr.startState.selection;
        if (
          before.ranges.length === 1 &&
          tr.selection.ranges.length === 1 &&
          before.main.empty &&
          tr.selection.main.empty &&
          tr.newDoc.lineAt(before.main.head).from === tr.newDoc.lineAt(tr.selection.main.head).from
        ) {
          return prev;
        }
      }
      return {
        area,
        focused,
        composing,
        showingResult,
        decorations: decorate(tr.state, area, focused && !showingResult, options),
      };
    },
    provide: (field) => EditorView.decorations.from(field, (value) => value.decorations),
  });
  return [
    field,
    EditorView.focusChangeEffect.of((_, focused) => focus.of(focused)),
    EditorView.updateListener.of(({ view, state }) => {
      const current = state.field(field);
      const { from, to } = view.viewport;
      const length = state.doc.length;
      const effects: StateEffect<unknown>[] = [];
      if (view.hasFocus !== current.focused) effects.push(focus.of(view.hasFocus));
      if (
        (current.area.from > 0 && from < current.area.from + BUFFER / 2) ||
        (current.area.to < length && to > current.area.to - BUFFER / 2)
      ) {
        effects.push(
          windowChanged.of({ from: Math.max(0, from - BUFFER), to: Math.min(length, to + BUFFER) }),
        );
      }
      if (effects.length)
        queueMicrotask(() => {
          if (view.state === state && view.dom.isConnected) view.dispatch({ effects });
        });
    }),
    EditorView.domEventHandlers({
      compositionstart(_event, view) {
        view.dispatch({ effects: composingChanged.of(true) });
        return false;
      },
      compositionend(_event, view) {
        view.dispatch({ effects: composingChanged.of(false) });
        return false;
      },
      mousedown(event) {
        if (!(event.ctrlKey || event.metaKey) || !(event.target instanceof Element)) return false;
        const link = event.target.closest<HTMLElement>(".live-link")?.dataset.liveLink;
        if (!link) return false;
        event.preventDefault();
        const template = document.createElement("template");
        template.innerHTML = renderMarkdown(link).html;
        const anchor = template.content.querySelector("a");
        const href = anchor?.getAttribute("href");
        if (href && anchor?.dataset.link === "external") void openExternal(href).catch(() => {});
        if (href && anchor?.dataset.link === "document") options.openDocument(href);
        return true;
      },
    }),
  ];
}
