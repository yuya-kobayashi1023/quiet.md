/** 比べる画面（競合・変更履歴）と Editor のあいだの受け渡し。 */
import type { RefObject } from "react";
import { invertedEffects, isolateHistory } from "@codemirror/commands";
import { Prec, StateEffect, type ChangeSpec } from "@codemirror/state";
import { EditorView, ViewPlugin } from "@codemirror/view";
import { addFrontmatter } from "@/domain/document/add-frontmatter";
import { detectFrontmatter, joinFrontmatter } from "@/domain/document/frontmatter-slice";
import { documentService } from "@/services/document-service";

export type EditorRef = RefObject<EditorView | null>;

/** IME の変換中なら、確定か取り消しまで待つ（AC-T-10）。待っているあいだは何も始めない。 */
export async function compositionSettled(editorView: EditorRef): Promise<void> {
  while (editorView.current?.compositionStarted) {
    const { contentDOM } = editorView.current;
    await new Promise<void>((resolve) =>
      contentDOM.addEventListener("compositionend", () => setTimeout(resolve, 0), { once: true }),
    );
  }
}

/**
 * Editor の外に持つ Front Matter の付け替え。本文の変更と同じ 1 回の変更として履歴に積み、
 * `Ctrl+Z` / `Ctrl+Y` で本文と一緒に戻す・やり直す。
 */
const frontmatterChange = StateEffect.define<{ from: string; to: string }>();

/** 付け替えの履歴を扱う拡張を入れた Editor。起動時のコードに足さないよう、初めて付け替えるときに入れる（G-010）。 */
const prepared = new WeakSet<EditorView>();

/** 本文の違うところだけを替える変更。カーソルと、変わらない部分の位置を保つ。 */
function bodyChange(before: string, after: string): ChangeSpec | undefined {
  if (before === after) return undefined;
  const shorter = Math.min(before.length, after.length);
  let from = 0;
  while (from < shorter && before[from] === after[from]) from++;
  let same = 0;
  while (same < shorter - from && before[before.length - 1 - same] === after[after.length - 1 - same]) same++;
  return { from, to: before.length - same, insert: after.slice(from, after.length - same) };
}

function prepare(editor: EditorView, prefix: RefObject<string>): void {
  if (prepared.has(editor)) return;
  prepared.add(editor);
  // 履歴が知っている Front Matter。メタデータ（Fields / Raw）での変更は Editor を通らないので、
  // 文書の変化から見つけて同じ履歴に 1 回の変更として積む。古い付け替えで後の変更を消さず、古い Redo も効かなくなる。
  // 新設の空行や Raw に書いたフェンスで本文も変わったら、本文も同じ 1 回の変更で Editor に合わせる（PR #124）。
  let known = prefix.current;
  const { loadId, session } = documentService.store.get();
  let seen = session?.text;
  const watch = ViewPlugin.define((view) => ({
    destroy: documentService.store.subscribe(() => {
      const state = documentService.store.get();
      // 読み直した文書は、作り直される Editor が受け持つ。
      if (!state.session || state.loadId !== loadId) return;
      const { text } = state.session;
      // 保存状態だけの通知では見ない（変換中は Editor の本文が文書より先に進んでいる）。
      if (text === seen) return;
      seen = text;
      const { bodyOffset } = detectFrontmatter(text);
      const now = text.slice(0, bodyOffset);
      // Front Matter も長さも同じなら、Editor から来た本文の入力。
      if (now === known && text.length === now.length + view.state.doc.length) return;
      // 本文の入力で境目が動いたときは、メタデータの変更ではない。Editor の外の Front Matter もそのまま（#128）。
      const body = view.state.doc.toString();
      if (joinFrontmatter(known, body) === text) return;
      const from = known;
      known = now;
      const changes = view.state.changes(bodyChange(body, text.slice(bodyOffset)));
      view.dispatch({
        changes,
        // 先頭に空行が入っても、カーソルは同じ文字の前に残す。
        selection: view.state.selection.map(changes, 1),
        effects: from === now ? undefined : frontmatterChange.of({ from, to: now }),
        annotations: isolateHistory.of("full"),
        filter: false,
      });
    }),
  }));
  editor.dispatch({
    effects: StateEffect.appendConfig.of([
      watch,
      invertedEffects.of((tr) =>
        tr.effects.flatMap((e) => (e.is(frontmatterChange) ? [frontmatterChange.of({ from: e.value.to, to: e.value.from })] : [])),
      ),
      // Editor の変更通知（Front Matter と本文をつないで文書にする）より先に、Front Matter を替える。
      Prec.highest(
        EditorView.updateListener.of((update) => {
          let changed = false;
          for (const tr of update.transactions) {
            for (const e of tr.effects) {
              if (e.is(frontmatterChange)) {
                prefix.current = known = e.value.to;
                changed = true;
              }
            }
          }
          // 本文が変わらないときは Editor から通知が来ないので、ここで文書に反映する。
          const next = joinFrontmatter(prefix.current, update.state.doc.toString());
          if (changed && !update.docChanged && next !== documentService.session?.text) documentService.edit(next);
        }),
      ),
    ]),
  });
}

/**
 * 内容を 1 回の変更として Editor に出す。前後の入力とは混ぜないので、`Ctrl+Z` 1 回で出す前の内容に戻る。
 * Front Matter だけが違うときも 1 回の変更になる（Front Matter は Editor の外の `prefix` に持つ）。
 */
export function showInEditor(content: string, editorView: EditorRef, prefix: RefObject<string>): void {
  const editor = editorView.current;
  const { bodyOffset } = detectFrontmatter(content);
  const body = content.slice(bodyOffset);
  const from = prefix.current;
  const to = content.slice(0, bodyOffset);
  prefix.current = to;
  if (!editor) return;
  // 文字が同じ（BOM・改行コードだけを戻した）ときも、このあとのメタデータの変更は履歴に積む。
  prepare(editor, prefix);
  const bodyChanged = editor.state.doc.toString() !== body;
  if (!bodyChanged && from === to) return;
  editor.dispatch({
    changes: bodyChanged ? { from: 0, to: editor.state.doc.length, insert: body } : undefined,
    effects: from === to ? undefined : frontmatterChange.of({ from, to }),
    annotations: isolateHistory.of("full"),
    // 読み取り専用のあいだも、この変更だけは通す。
    filter: false,
  });
}

/**
 * 「Metadata を追加」（U-018）。閉じフェンスのあとの空行は本文に入るので、Front Matter と一緒に Editor へ出す。
 * 文書だけを替えると Editor の本文とずれ、後の変更が履歴に入らず、古い Undo / Redo が上書きする。
 */
export function addMetadata(editorView: EditorRef, prefix: RefObject<string>): void {
  // 変換の確定分などがまだ文書に入っていなければ、先に入れる。
  documentService.syncPendingEdit(true);
  const { session } = documentService;
  if (!session) return;
  if (editorView.current) prepare(editorView.current, prefix);
  documentService.edit(addFrontmatter(session.text));
}
