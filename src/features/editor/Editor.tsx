/**
 * Editor（CodeMirror 6 / U-003）。
 *
 * 守るべき制約:
 * - Markdown の記号だけを控えめに色付ける（ui-spec.md §8）
 * - IME 入力で文字を落とさない（AC-C）
 * - **外から text を流し込み直さない。**カーソル・選択・スクロールが飛ぶ（U-008）
 * - 箇条書きの Enter / Tab / Shift+Tab は階層編集として扱う（list-keymap）
 * - 設定変更は Compartment で差し替える。EditorState を作り直さない
 * - Editor 内部に二重スクロールを作らない（ui-spec.md §6）
 *
 * 拡張の構成は `extensions.ts`。テストと同じものを使う。
 */

import { useEffect, useRef } from "react";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { redoDepth, undoDepth } from "@codemirror/commands";
import { indentUnit } from "@codemirror/language";
import { baseTheme, coreExtensions } from "./extensions";
import type { LiveOptions } from "./live-markdown";
import type { EditorContextTarget } from "./EditorContextMenu";
import type { ImageSaver } from "./image-paste";
import { isComposingEvent } from "@/ui/ime";
import "./editor.css";

interface EditorProps {
  live?: LiveOptions;
  /** 初期値。以降このコンポーネントは外から text を受け取らない。 */
  initialText: string;
  /** 文書が切り替わったことを示す。これが変わったときだけ内容を差し替える。 */
  documentKey: string;
  fontSize: number;
  tabWidth: number;
  lineWrap: boolean;
  spellCheck: boolean;
  /** 全角の英数字と記号を IME 確定時に半角へ直す（ADR-022）。 */
  halfWidthAscii: boolean;
  /** 区切り記号（： ； ， ． ～）も半角にする。halfWidthAscii が false なら効かない。 */
  halfWidthSeparators: boolean;
  /** 執筆中の段落以外を薄く表示する（ADR-034）。表示だけで、文書は変えない。 */
  focusMode?: boolean;
  /** 入力中の行を編集ペインの縦中央付近に保つ（ADR-034）。 */
  typewriterMode?: boolean;
  /**
   * 本文がこれから置き換わるので、入力を受け付けない（比べる画面の決定を書いているあいだ）。
   * 置き換える変更だけは `filter: false` で通す。
   */
  locked?: boolean;
  onChange: (text: string) => void;
  /** IME 変換中などで未同期の編集が発生した最初の 1 回だけ通知する（全文は読まない）。 */
  onPendingChange?: (readBody: () => string) => void;
  onCursorChange: (info: { line: number; column: number }) => void;
  onReady: (view: EditorView) => void;
  /**
   * 作り直し・unmount で破棄する直前。選択や scroll はまだ読める。
   * 外部変更の読み直しで位置を引き継ぐために使う（ADR-033）。
   */
  onDispose?: (view: EditorView) => void;
  /** クリップボードの画像を保存して相対パスを返す。無ければ画像の貼り付けは既定のまま。 */
  onPasteImage?: ImageSaver;
  /** 本文の右クリック（ADR-025）。無ければ WebView の既定メニューのまま。 */
  onContextMenu?: (target: EditorContextTarget) => void;
}

export function Editor({
  live,
  initialText,
  documentKey,
  fontSize,
  tabWidth,
  lineWrap,
  spellCheck,
  halfWidthAscii,
  halfWidthSeparators,
  focusMode = false,
  typewriterMode = false,
  locked = false,
  onChange,
  onPendingChange,
  onCursorChange,
  onReady,
  onDispose,
  onPasteImage,
  onContextMenu,
}: EditorProps) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);

  // 設定ごとに Compartment を持ち、再構成で差し替える。
  const wrapCompartment = useRef(new Compartment());
  const liveCompartment = useRef(new Compartment());
  const tabCompartment = useRef(new Compartment());
  const fontCompartment = useRef(new Compartment());
  const halfWidthCompartment = useRef(new Compartment());
  const focusCompartment = useRef(new Compartment());
  const typewriterCompartment = useRef(new Compartment());
  const lockCompartment = useRef(new Compartment());

  // 最新の callback を ref 経由で参照する。
  // これらの変化で Editor を作り直すと、そのたびにカーソルが飛ぶ（U-008）。
  const latestCallbacks = {
    onChange,
    onPendingChange,
    onCursorChange,
    onReady,
    onDispose,
    onPasteImage,
    onContextMenu,
  };
  const callbacks = useRef(latestCallbacks);
  callbacks.current = latestCallbacks;
  const latestInitial = {
    initialText,
    fontSize,
    tabWidth,
    lineWrap,
    spellCheck,
    halfWidthAscii,
    halfWidthSeparators,
  };
  const initial = useRef(latestInitial);
  initial.current = latestInitial;

  useEffect(() => {
    const parent = host.current;
    if (!parent) return;
    const settings = initial.current;

    // IME 変換中（compositionstart〜compositionend）の中間更新では
    // 毎回 doc.toString() や React 再描画・Preview 更新を走らせない。
    // 確定時（compositionend / 非変換トランザクション / blur）に 1 回だけ同期する。
    let composing = false;
    let pendingComposeChange = false;
    let composeFlushTimer: ReturnType<typeof setTimeout> | null = null;

    const clearComposeFlushTimer = () => {
      if (composeFlushTimer != null) {
        clearTimeout(composeFlushTimer);
        composeFlushTimer = null;
      }
    };

    const emitCursor = (instance: EditorView) => {
      const head = instance.state.selection.main.head;
      const line = instance.state.doc.lineAt(head);
      callbacks.current.onCursorChange({
        line: line.number,
        column: head - line.from + 1,
      });
    };

    const flushComposed = (instance: EditorView) => {
      clearComposeFlushTimer();
      if (!pendingComposeChange) return;
      pendingComposeChange = false;
      callbacks.current.onChange(instance.state.doc.toString());
      emitCursor(instance);
    };

    const readBody = () => instance.state.doc.toString();

    const extensions: Extension[] = [
      ...coreExtensions(),
      liveCompartment.current.of([]),
      // 全角記号の置き換え（下の effect で設定に応じて読み込む）。
      halfWidthCompartment.current.of([]),
      // 画像貼り付けは実際に画像を貼ったときだけ読み込む。
      EditorView.domEventHandlers({
        paste(event, instance) {
          const data = event.clipboardData;
          if (!data || instance.composing) return false;
          const file =
            Array.from(data.files).find((f) => f.type.startsWith("image/")) ??
            Array.from(data.items)
              .find((i) => i.kind === "file" && i.type.startsWith("image/"))
              ?.getAsFile() ??
            null;
          if (!file) return false;
          const saver = callbacks.current.onPasteImage;
          if (!saver) return false;
          event.preventDefault();
          void import("./image-paste").then(({ handleImagePaste }) =>
            handleImagePaste(instance, file, saver),
          );
          return true;
        },
      }),
      EditorView.domEventHandlers({
        compositionstart: (_event, instance) => {
          // 前の変換の確定分が 0ms 同期前に残っていれば、次の変換を始める前に必ず flush する。
          flushComposed(instance);
          composing = true;
          return false;
        },
        compositionend: (_event, instance) => {
          composing = false;
          clearComposeFlushTimer();
          // CodeMirror が確定文字列を microtask で flush した直後に同期する。
          composeFlushTimer = setTimeout(() => {
            composeFlushTimer = null;
            if (instance.dom.isConnected) flushComposed(instance);
          }, 0);
          return false;
        },
        blur: (_event, instance) => {
          composing = false;
          flushComposed(instance);
          return false;
        },
        contextmenu: (event, view) => {
          const handler = callbacks.current.onContextMenu;
          if (!handler) return false;
          event.preventDefault();
          const cell = event.target instanceof Element ? event.target.closest("th, td") : null;
          const widget = cell?.closest(".live-widget");
          const tablePos = widget ? view.posAtDOM(widget) : undefined;
          const pos = tablePos ?? view.posAtCoords({ x: event.clientX, y: event.clientY });
          const before = view.state.selection.main;
          if (pos != null && (pos < before.from || pos > before.to)) {
            view.dispatch({ selection: { anchor: pos } });
          }
          const selection = view.state.selection.main;
          handler({
            tablePos,
            tableCell:
              cell instanceof HTMLTableCellElement
                ? { row: cell.closest("tr")!.rowIndex, column: cell.cellIndex }
                : undefined,
            position: { x: event.clientX, y: event.clientY },
            selected: view.state.sliceDoc(selection.from, selection.to),
            canUndo: undoDepth(view.state) > 0,
            canRedo: redoDepth(view.state) > 0,
          });
          return true;
        },
      }),
      baseTheme,
      // フォーカス・タイプライター（ADR-034）は on のときだけ読み込む（下の effect）。
      focusCompartment.current.of([]),
      typewriterCompartment.current.of([]),
      lockCompartment.current.of([]),
      wrapCompartment.current.of(settings.lineWrap ? EditorView.lineWrapping : []),
      tabCompartment.current.of([
        EditorState.tabSize.of(settings.tabWidth),
        indentUnit.of(" ".repeat(settings.tabWidth)),
      ]),
      fontCompartment.current.of(
        EditorView.theme({ "&": { fontSize: `${settings.fontSize}px` } }),
      ),
      EditorView.contentAttributes.of({
        spellcheck: String(settings.spellCheck),
        "aria-label": "Markdown エディタ",
      }),
      EditorView.updateListener.of((update) => {
        const isComposing =
          composing ||
          update.view.composing ||
          update.transactions.some((tr) => tr.isUserEvent("input.type.compose"));
        if (isComposing) {
          if (update.docChanged) {
            pendingComposeChange = true;
            // 変換途中の blur/flush 保存でサービス側が pendingEdit を消費したあとも、
            // 同じ変換の後続更新で再登録して dirty 保護を戻せるよう毎回通知する（既登録なら O(1) no-op）。
            callbacks.current.onPendingChange?.(readBody);
            // compositionend の 0ms 同期より後に最後の compose トランザクションが届いたら、
            // 次の入力や blur を待たずにもう一度同期を予約する（dirty の点を残さない）。
            if (!composing && !update.view.composing && composeFlushTimer == null) {
              composeFlushTimer = setTimeout(() => {
                composeFlushTimer = null;
                if (instance.dom.isConnected) flushComposed(instance);
              }, 0);
            }
          }
          return;
        }
        if (update.docChanged || pendingComposeChange) {
          clearComposeFlushTimer();
          pendingComposeChange = false;
          callbacks.current.onChange(update.state.doc.toString());
        }
        if (update.selectionSet || update.docChanged) {
          emitCursor(update.view);
        }
      }),
    ];

    const instance = new EditorView({
      state: EditorState.create({ doc: settings.initialText, extensions }),
      parent,
    });
    // compositionstart 直後（view.composing が false の間）や isComposing / keyCode 229 の Enter が
    // CodeMirror の keymap に preventDefault されないよう、伝播だけ止める（#80）。
    const guardImeEnter = (e: KeyboardEvent) => {
      if (
        !instance.composing &&
        (e.key === "Enter" || e.keyCode === 13) &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        (instance.compositionStarted || isComposingEvent(e))
      ) {
        e.stopImmediatePropagation();
      }
    };
    instance.contentDOM.addEventListener("keydown", guardImeEnter, true);
    view.current = instance;
    callbacks.current.onReady(instance);

    return () => {
      instance.contentDOM.removeEventListener("keydown", guardImeEnter, true);
      clearComposeFlushTimer();
      pendingComposeChange = false;
      composing = false;
      callbacks.current.onDispose?.(instance);
      instance.destroy();
      view.current = null;
    };
    // documentKey が変わったときだけ作り直す。text や設定の変化では作り直さない。
  }, [documentKey]);

  const reconfigure = (compartment: Compartment, ext: Extension) => {
    view.current?.dispatch({ effects: compartment.reconfigure(ext) });
  };

  // 設定の反映。dispatch による再構成なので、カーソルと履歴は保たれる。
  // Live の装飾は Preview と同じ描画（remark / highlight.js）を使うので遅延読み込みする。
  // 初期バンドルに描画系を含めない（vite.config.ts の chunk 分割）。
  useEffect(() => {
    if (!live) {
      reconfigure(liveCompartment.current, []);
      return;
    }
    let cancelled = false;
    void import("./live-markdown").then(({ liveMarkdown }) => {
      if (!cancelled) reconfigure(liveCompartment.current, liveMarkdown(live));
    });
    return () => {
      cancelled = true;
    };
  }, [documentKey, live]);

  useEffect(() => {
    reconfigure(wrapCompartment.current, lineWrap ? EditorView.lineWrapping : []);
  }, [lineWrap]);

  useEffect(() => {
    reconfigure(tabCompartment.current, [
      EditorState.tabSize.of(tabWidth),
      indentUnit.of(" ".repeat(tabWidth)),
    ]);
  }, [tabWidth]);

  useEffect(() => {
    reconfigure(fontCompartment.current, EditorView.theme({ "&": { fontSize: `${fontSize}px` } }));
  }, [fontSize]);

  useEffect(() => {
    const content = view.current?.contentDOM;
    if (content) content.spellcheck = spellCheck;
  }, [spellCheck]);

  useEffect(() => {
    const compartment = halfWidthCompartment.current;
    if (!halfWidthAscii) {
      reconfigure(compartment, []);
      return;
    }
    let cancelled = false;
    void import("./fullwidth-input")
      .then(({ fullWidthInput }) => {
        if (!cancelled) {
          reconfigure(
            compartment,
            fullWidthInput({ ascii: halfWidthAscii, separators: halfWidthSeparators }),
          );
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [documentKey, halfWidthAscii, halfWidthSeparators]);

  // 入力の側だけでなく、コマンドからの変更も止める（readOnly は入力とコマンドへの目印、changeFilter が実際に止める）。
  useEffect(() => {
    reconfigure(
      lockCompartment.current,
      locked ? [EditorState.readOnly.of(true), EditorState.changeFilter.of(() => false)] : [],
    );
  }, [documentKey, locked]);

  // フォーカス・タイプライター（ADR-034）。既定 off なので、on にしたときだけ読み込む（初期バンドルに含めない）。
  // Editor を作り直すと Compartment は空に戻るので、documentKey でも掛け直す。
  useEffect(() => {
    const compartment = focusCompartment.current;
    if (!focusMode) {
      reconfigure(compartment, []);
      return;
    }
    let cancelled = false;
    void import("./focus-mode")
      .then(({ focusMode: extension }) => {
        if (!cancelled) reconfigure(compartment, extension());
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [documentKey, focusMode]);

  useEffect(() => {
    const compartment = typewriterCompartment.current;
    if (!typewriterMode) {
      reconfigure(compartment, []);
      return;
    }
    let cancelled = false;
    void import("./typewriter")
      .then(({ typewriter }) => {
        if (!cancelled) reconfigure(compartment, typewriter());
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [documentKey, typewriterMode]);

  return <div className="editor-host" ref={host} />;
}
