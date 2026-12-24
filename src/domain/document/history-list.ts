/** 変更履歴の一覧（ADR-037 §4）に出す文字を作る純粋ロジック。 */
import { LINE_MINE, LINE_SAME, type CompareModel } from "./compare-view";
import type { HistoryTrigger } from "./types";

const MINUTE = 60_000;
const pad2 = (n: number) => String(n).padStart(2, "0");

/** 版の時刻。「3 分前」「今日 10:05」「昨日 18:40」「12/14 09:12」。年が違えば年も出す。 */
export function historyWhen(at: number, now: number): string {
  const elapsed = now - at;
  if (elapsed >= 0 && elapsed < MINUTE) return "たった今";
  if (elapsed >= 0 && elapsed < 60 * MINUTE) return `${Math.floor(elapsed / MINUTE)} 分前`;
  const d = new Date(at);
  const today = new Date(now);
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  const time = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  if (d.toDateString() === today.toDateString()) return `今日 ${time}`;
  if (d.toDateString() === yesterday.toDateString()) return `昨日 ${time}`;
  const date = `${d.getMonth() + 1}/${d.getDate()} ${time}`;
  return d.getFullYear() === today.getFullYear() ? date : `${d.getFullYear()}/${date}`;
}

/** 「3 分前の版」「今日 10:05 の版」。 */
export function versionName(at: number, now: number): string {
  const when = historyWhen(at, now);
  return /\d$/.test(when) ? `${when} の版` : `${when}の版`;
}

export const TRIGGER_LABELS: Record<HistoryTrigger, string> = {
  save: "保存",
  leave: "閉じる前の保存",
  open: "開いたときの内容",
  external: "外で変更された版",
  restore: "戻す前の内容",
  discarded: "保存されなかった変更（破棄）",
};

export interface CharDelta {
  /** この版にあって、今の内容に無い字数。 */
  added: number;
  /** 今の内容にあって、この版に無い字数。 */
  removed: number;
}

const countChars = (text: string) => {
  let count = 0;
  for (const char of text) if (char !== "\n") count += 1;
  return count;
};

/**
 * 今の内容（mine）と版（theirs）の字数の差。改行は数えない。
 * 行の中の違いが分かるかたまりは違う文字だけ、行ごと違うかたまり（印が無い）は行の全体を数える。
 */
export function charDelta(model: CompareModel): CharDelta {
  const delta = { mine: 0, theirs: 0 };
  const lines = model.text.split("\n");
  let offset = 0;
  let mark = 0;
  for (let line = 0; line < lines.length; ) {
    if (model.kinds[line] === LINE_SAME) {
      offset += lines[line]!.length + 1;
      line += 1;
      continue;
    }
    const whole = { mine: 0, theirs: 0 };
    do {
      whole[model.kinds[line] === LINE_MINE ? "mine" : "theirs"] += countChars(lines[line]!);
      offset += lines[line]!.length + 1;
      line += 1;
    } while (line < lines.length && model.kinds[line] !== LINE_SAME);
    const marked = { mine: 0, theirs: 0 };
    let hasMarks = false;
    for (let m = model.marks[mark]; m && m.from < offset; m = model.marks[(mark += 1)]) {
      hasMarks = true;
      marked[m.side] += countChars(model.text.slice(m.from, m.to));
    }
    const counted = hasMarks ? marked : whole;
    delta.mine += counted.mine;
    delta.theirs += counted.theirs;
  }
  return { added: delta.theirs, removed: delta.mine };
}

/** 「+120 / −30 字」。 */
export const formatCharDelta = ({ added, removed }: CharDelta) => `+${added} / −${removed} 字`;
