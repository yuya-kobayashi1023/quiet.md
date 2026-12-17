/**
 * 比べる画面（ADR-038 §2 / ADR-037 §4）に出す 1 列の本文を組み立てる純粋ロジック。
 *
 * 自分の版を基準に、かたまりの位置で「自分の行（−）」のすぐ後ろに「外部の行（+）」を差し込む。
 * 違いの無い長い範囲は、かたまりの前後 3 行だけ残して折りたたむ。
 * 結果は Worker から postMessage で渡せる形（文字列・数値・配列だけ）にする。
 */
import type { ConflictDiff, TextRange } from "./conflict-diff";

/** 1 列の本文の行の種類。 */
export const LINE_SAME = 0;
export const LINE_MINE = 1;
export const LINE_THEIRS = 2;
export type CompareLineKind = typeof LINE_SAME | typeof LINE_MINE | typeof LINE_THEIRS;

/** 違いの無い範囲で、かたまりの前後に残す行数（ADR-038 §2）。 */
export const CONTEXT_LINES = 3;
/** これより少ない行は折りたたまない（1 行を「1 行」と畳んでも読みやすくならない）。 */
export const MIN_FOLD_LINES = 2;

export interface CompareMark extends TextRange {
  side: "mine" | "theirs";
}

/** 折りたたむ行の範囲 [fromLine, toLine)。0 始まりの 1 列の本文の行番号。 */
export interface CompareFold {
  fromLine: number;
  toLine: number;
}

export interface CompareModel {
  /** 1 列の本文（行を `\n` でつないだもの）。 */
  text: string;
  /** 行ごとの種類（LINE_SAME / LINE_MINE / LINE_THEIRS）。 */
  kinds: CompareLineKind[];
  /** かたまりの最初の行（1 列の本文の行番号）。かたまりの順。 */
  hunkLines: number[];
  /** 行の中で違う文字（1 列の本文の UTF-16 位置）。 */
  marks: CompareMark[];
  folds: CompareFold[];
  /** かたまりの数（見出しの「N か所」）。 */
  count: number;
  /** 打ち切らずに最後まで計算できたか（ConflictDiff.precise）。 */
  precise: boolean;
}

export function buildCompareModel(diff: ConflictDiff, context = CONTEXT_LINES): CompareModel {
  const lines: string[] = [];
  const kinds: CompareLineKind[] = [];
  const hunkLines: number[] = [];
  const marks: CompareMark[] = [];
  const folds: CompareFold[] = [];
  let offset = 0;

  const push = (line: string, kind: CompareLineKind) => {
    lines.push(line);
    kinds.push(kind);
    offset += line.length + 1;
  };
  const pushSame = (from: number, to: number, isFirst: boolean, isLast: boolean) => {
    const start = lines.length;
    for (let l = from; l < to; l += 1) push(diff.mineLines[l]!, LINE_SAME);
    if (diff.hunks.length === 0) return;
    const keepBefore = isFirst ? 0 : context;
    const keepAfter = isLast ? 0 : context;
    const foldFrom = start + keepBefore;
    const foldTo = lines.length - keepAfter;
    if (foldTo - foldFrom >= MIN_FOLD_LINES) folds.push({ fromLine: foldFrom, toLine: foldTo });
  };
  const pushSide = (
    source: readonly string[],
    from: number,
    to: number,
    kind: CompareLineKind,
    ranges: TextRange[] | null,
    side: CompareMark["side"],
  ) => {
    const base = offset;
    for (let l = from; l < to; l += 1) push(source[l]!, kind);
    // かたまりの本文は行を `\n` でつないだものなので、1 列の本文でも同じ並びで続く。
    for (const r of ranges ?? []) marks.push({ from: base + r.from, to: base + r.to, side });
  };

  let pos = 0;
  diff.hunks.forEach((hunk, i) => {
    pushSame(pos, hunk.mineFrom, i === 0, false);
    hunkLines.push(lines.length);
    pushSide(diff.mineLines, hunk.mineFrom, hunk.mineTo, LINE_MINE, hunk.mineMarks, "mine");
    pushSide(diff.theirsLines, hunk.theirsFrom, hunk.theirsTo, LINE_THEIRS, hunk.theirsMarks, "theirs");
    pos = hunk.mineTo;
  });
  pushSame(pos, diff.mineLines.length, diff.hunks.length === 0, true);

  return {
    text: lines.join("\n"),
    kinds,
    hunkLines,
    marks,
    folds,
    count: diff.hunks.length,
    precise: diff.precise,
  };
}
