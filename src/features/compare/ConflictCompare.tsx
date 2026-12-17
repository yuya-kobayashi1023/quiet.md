/**
 * 競合の比べる画面（ADR-038 §3）。比べる画面（CompareView）に、かたまりの選択と決める操作を足す。
 *
 * - 開いた直後はすべて「自分」。かたまりごとに「自分 / 外部」を選ぶ
 * - 「すべて自分の版」「すべて外部の版」はそのまま決める。「この内容で決める」は選んだとおりに決める
 *   （すべて自分なら「自分の変更を残す」、すべて外部なら「外部の版にする」と同じ経路。混ざっていれば部分的な取り込み）
 * - 決めるのは開いたときの外部の版 B に対してだけ（documentService.decideConflict）。B 以降に外で変わったら
 *   何もせず、呼び出し元が C で作り直す（AC-T-8）
 * - 決めている間は操作を止める（二重に決めない）。閉じるのは止めない（何も決めずに戻るだけ）
 */
import { useCallback, useState } from "react";
import { assembleFromModel, type CompareModel } from "@/domain/document/compare-view";
import { countTheirs, toggleChoice, type HunkChoice } from "@/domain/document/conflict-diff";
import { documentService, type ConflictCompare as ConflictVersions, type ConflictOutcome } from "@/services/document-service";
import CompareView from "./CompareView";

export interface ConflictCompareProps {
  versions: ConflictVersions;
  /** 見出しの下に出す一文（作り直したとき）。 */
  notice?: string;
  /**
   * 決め終えた。`content` は部分的な取り込みで原本に書いた本文（Editor に 1 回の変更として入れる）。
   * 自分の版・外部の版のときは null。
   */
  onDecided: (outcome: ConflictOutcome, content: string | null) => void;
  onClose: () => void;
}

export default function ConflictCompare({ versions, notice, onDecided, onClose }: ConflictCompareProps) {
  const [model, setModel] = useState<CompareModel | null>(null);
  const [choices, setChoices] = useState<HunkChoice[]>([]);
  const [current, setCurrent] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);

  const onModel = useCallback((m: CompareModel) => {
    setModel(m);
    // 開いた直後はすべて「自分」（ADR-038 §3。initialSelection と同じ）。
    setChoices(Array.from({ length: m.count }, (): HunkChoice => "mine"));
  }, []);

  const decide = async (decision: "mine" | "theirs" | "selected") => {
    if (busy || !model) return;
    let target: "mine" | "theirs" | { content: string } = decision === "selected" ? "mine" : decision;
    let content: string | null = null;
    if (decision === "selected") {
      const theirs = countTheirs(choices);
      if (theirs === model.count && theirs > 0) target = "theirs";
      else if (theirs > 0) {
        content = assembleFromModel(model, choices);
        target = { content };
      }
    }
    setBusy(true);
    let outcome: ConflictOutcome = "unresolved";
    try {
      outcome = await documentService.decideConflict(versions.revision, target);
    } finally {
      setBusy(false);
      onDecided(outcome, outcome === "resolved" ? content : null);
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
