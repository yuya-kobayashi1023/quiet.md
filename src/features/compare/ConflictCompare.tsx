/**
 * 競合の比べる画面（ADR-038 §3）。比べる画面（CompareView）に、かたまりの選択と決める操作を足す。
 *
 * - 開いた直後はすべて「自分」。かたまりごとに「自分 / 外部」を選ぶ
 * - 「すべて自分の版」「すべて外部の版」はそのまま決める。「この内容で決める」は選んだとおりに決める
 *   （すべて自分なら「自分の変更を残す」、すべて外部なら「外部の版にする」と同じ経路。混ざっていれば部分的な取り込み）
 * - 決めるのは開いたときの外部の版 B に対してだけ（documentService.decideConflict）。B 以降に外で変わったら
 *   何もせず、呼び出し元が C で作り直す（AC-T-8）
 * - 決めている間は操作を止める（二重に決めない）。閉じるのは止めない（書込の応答が返らなくても戻れる。
 *   部分的な取り込みの結果が Editor に入るまで、Editor は読み取り専用）
 *
 * 開く操作（openConflictDiff）もここに置き、App は入口で読み込む（Entry を増やさない。G-010）。開いているかどうかは
 * documentService が `compare` に持ち、開き始めてから閉じるまで Editor は読み取り専用。
 */
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { EditorView } from "@codemirror/view";
import { assembleFromModel, type CompareModel } from "@/domain/document/compare-view";
import { countTheirs, toggleChoice, type HunkChoice } from "@/domain/document/conflict-diff";
import { detectFrontmatter } from "@/domain/document/frontmatter-slice";
import { CONFLICT_CHANGED_MESSAGE, documentService, type CompareSession, type ConflictOutcome } from "@/services/document-service";
import CompareView from "./CompareView";

type EditorRef = RefObject<EditorView | null>;

/**
 * 競合の比べる画面を開く（ADR-038 §1 / §4）。IME の変換中は開かず、確定か取り消しのあと、同期した本文で開く（AC-T-10）。
 * 変換中に読み取り専用にすると、変換中の文字を捨ててしまう。確定を待つあいだは何も始めていないので、ほかの操作を妨げない。
 */
export async function openConflictDiff(editorView: EditorRef, notice?: string): Promise<void> {
  const path = documentService.session?.path;
  while (editorView.current?.compositionStarted) {
    const { contentDOM } = editorView.current;
    await new Promise<void>((resolve) =>
      contentDOM.addEventListener("compositionend", () => setTimeout(resolve, 0), { once: true }),
    );
  }
  // 確定を待つあいだに別の文書へ移っていたら、その文書の差分は開かない。
  if (documentService.session?.path === path) await documentService.openConflictCompare(notice);
}

export interface ConflictCompareProps {
  view: CompareSession;
  editorView: EditorRef;
  /** Editor の外に持つ Front Matter。部分的な取り込みの結果を入れるときに一緒に替える。 */
  frontmatterPrefix: RefObject<string>;
  /** 支援技術にだけ伝える。 */
  notifyQuiet: (message: string) => void;
}

const onClose = () => documentService.closeCompare();

export default function ConflictCompare({ view, editorView, frontmatterPrefix, notifyQuiet }: ConflictCompareProps) {
  const { versions, notice } = view;
  const [model, setModel] = useState<CompareModel | null>(null);
  const [choices, setChoices] = useState<HunkChoice[]>([]);
  const [current, setCurrent] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);

  /** 今の版で作り直す。失敗したら比較は閉じ、競合の banner に戻る（例外を外へ出さない）。 */
  const reopen = useCallback(
    (message?: string) => void openConflictDiff(editorView, message).catch(() => {}),
    [editorView],
  );

  // 決め始めた・作り直しを始めた。この画面からはもう作り直さない。
  const settled = useRef(false);
  useEffect(() => {
    const check = () => {
      const { session } = documentService;
      // 比べている文書が替わった（名前の変更）・ほかの経路で競合が解けたら閉じる。
      if (session?.path !== versions.path || session.saveState === "clean" || session.saveState === "missing") return onClose();
      // Editor は読み取り専用だが、Editor を通らない編集（Front Matter）で原稿が進むことがある。見せないまま決めさせない。
      if (settled.current || session.saveState !== "conflict" || session.text === versions.mine) return;
      settled.current = true;
      reopen(notice);
    };
    check();
    return documentService.store.subscribe(check);
  }, [versions, notice, reopen]);

  // 部分的な取り込みの結果が本文になった瞬間に、Editor を同じ本文にそろえる（1 回の変更なので Ctrl+Z で決める前に
  // 戻せる）。documentService が決着と同じ同期区間で呼ぶ。書けたあとで競合に戻った（外で変わった・確かめられない）ときも
  // 呼ばれる。決める操作の完了（控えの片付けのあと）まで遅らせると、そのあいだの追記が結果を上書きする。
  const showDecided = (content: string) => {
    const editor = editorView.current;
    const { bodyOffset } = detectFrontmatter(content);
    const body = content.slice(bodyOffset);
    frontmatterPrefix.current = content.slice(0, bodyOffset);
    if (editor && editor.state.doc.toString() !== body) {
      // 読み取り専用のあいだも、この変更だけは通す。
      editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: body }, filter: false });
    }
  };

  const onDecided = (outcome: ConflictOutcome) => {
    // 決めているあいだに閉じた・別の比較を開いたなら、その画面には触れない（理由は競合の banner に出ている）。
    if (documentService.store.get().compare?.view === view) {
      // B 以降に外で変わったら、差分を今のディスクの版で作り直し、選び直させる（AC-T-8）。ほかは閉じる。
      if (outcome === "changed") reopen(CONFLICT_CHANGED_MESSAGE);
      else onClose();
    }
    // 決めたあとの通知は出さない。支援技術にだけ伝える（ADR-038 §3・AC-R-6）。
    if (outcome === "resolved") notifyQuiet("競合を解決しました");
  };

  const onModel = useCallback((m: CompareModel) => {
    setModel(m);
    // 開いた直後はすべて「自分」（ADR-038 §3。initialSelection と同じ）。
    setChoices(Array.from({ length: m.count }, (): HunkChoice => "mine"));
  }, []);

  const decide = async (decision: "mine" | "theirs" | "selected") => {
    // 作り直しが始まっていたら、古い差分では決めさせない。
    if (busy || !model || documentService.store.get().compare?.seq !== view.seq) return;
    let target: "mine" | "theirs" | { content: string } = decision === "selected" ? "mine" : decision;
    if (decision === "selected") {
      const theirs = countTheirs(choices);
      if (theirs === model.count && theirs > 0) target = "theirs";
      else if (theirs > 0) target = { content: assembleFromModel(model, choices) };
    }
    settled.current = true;
    setBusy(true);
    let outcome: ConflictOutcome = "unresolved";
    try {
      ({ outcome } = await documentService.decideConflict(versions.revision, target, showDecided));
    } finally {
      setBusy(false);
      onDecided(outcome);
    }
  };

  const ready = model != null && !busy;
  return (
    <CompareView
      mine={versions.mine}
      theirs={versions.theirs}
      heading="外部の版との差分"
      theirsLabel="外部"
      notice={notice}
      onModel={onModel}
      selection={{
        choices,
        current,
        onToggle: (i) => setChoices((c) => toggleChoice(c, i)),
        onCurrent: setCurrent,
      }}
      actions={
        <>
          <button type="button" disabled={!ready} onClick={() => void decide("mine")}>
            すべて自分の版
          </button>
          <button type="button" disabled={!ready} onClick={() => void decide("theirs")}>
            すべて外部の版
          </button>
          <button type="button" disabled={!ready} onClick={() => void decide("selected")}>
            この内容で決める
          </button>
        </>
      }
      onClose={onClose}
    />
  );
}
