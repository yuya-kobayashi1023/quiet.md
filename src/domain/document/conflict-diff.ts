/**
 * 競合したときの差分（ADR-038 §2 / §3）の純粋ロジック。
 *
 * - 自分の版（mine）と外部の版（theirs）を行単位で比べ、違う行のかたまり（hunk）に分ける
 * - かたまりの中は、書記素（grapheme）単位で違う文字を示す。日本語の 1 文字、絵文字（サロゲートペア・ZWJ 結合）も割らない
 * - かたまりごとに「自分 / 外部」を選び、結果の本文を組み立てる。既定はすべて「自分」
 *
 * 比べる前に BOM を外し、CRLF を LF にそろえる（メモリ上の本文と同じ形。Rust の read と同じく単独の CR はそのまま）。
 * 改行コードや BOM だけの違いはかたまりにしない。結果は LF・BOM なしで、保存時に文書の lineEnding / hasBom へ戻す。
 *
 * 計算量は「編集の数」で打ち切る（決定論的。時刻は見ない）。打ち切ったら、その範囲を 1 つのかたまりにまとめ、
 * `precise: false` にする（AC-T-13 の「粗い差分を先に出してよい」）。粗くても、組み立てた結果は必ず正しい。
 */

/** かたまりごとの選択。 */
export type HunkChoice = "mine" | "theirs";

/** かたまりの本文（行を `\n` でつないだもの）の中の範囲。UTF-16 の位置で、書記素の途中を指さない。 */
export interface TextRange {
  from: number;
  to: number;
}

export interface DiffHunk {
  /** 自分の版で置き換わる行の範囲 [mineFrom, mineTo)。0 始まり。片方だけの追加なら空（from === to）。 */
  mineFrom: number;
  mineTo: number;
  /** 外部の版の行の範囲 [theirsFrom, theirsTo)。 */
  theirsFrom: number;
  theirsTo: number;
  /** 文字単位で違うところ（自分の側）。大きすぎて文字単位を出さないときは null（行全体が違うものとして示す）。 */
  mineMarks: TextRange[] | null;
  /** 文字単位で違うところ（外部の側）。 */
  theirsMarks: TextRange[] | null;
}

export interface ConflictDiff {
  /** 比べた自分の版の行（BOM なし・LF で分けたもの）。末尾改行は最後の空行で表す。 */
  mineLines: readonly string[];
  theirsLines: readonly string[];
  hunks: readonly DiffHunk[];
  /** 打ち切らずに最後まで計算できたか。false のときは粗い差分（かたまりが大きめ）。 */
  precise: boolean;
}

/** 行単位で探す編集の数の上限。これを超える範囲は粗い 1 つのかたまりにする。 */
export const MAX_LINE_EDITS = 1000;
/** 文字単位で比べるかたまりの大きさの上限（書記素の数、片側）。 */
export const MAX_MARK_UNITS = 20_000;
/** 文字単位で探す編集の数の上限（1 つのかたまり）。 */
export const MAX_MARK_EDITS = 500;
/**
 * 文書全体で文字単位の比較に使ってよい書記素の合計。区切った分は、文字単位を出せなかったかたまりの分も差し引く。
 * 使い切ったら、残りのかたまりは書記素に分けずに行全体で示す。
 */
export const MAX_TOTAL_MARK_UNITS = 200_000;

/** BOM を外し、CRLF を LF にそろえる（Rust の read と同じ正規化）。 */
export function normalizeForDiff(text: string): string {
  const withoutBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  return withoutBom.replace(/\r\n/g, "\n");
}

export function computeConflictDiff(mine: string, theirs: string): ConflictDiff {
  const mineLines = normalizeForDiff(mine).split("\n");
  const theirsLines = normalizeForDiff(theirs).split("\n");

  // 共通の先頭・末尾の行は、文字列のまま先に外す（真ん中だけを番号にする）。
  let head = 0;
  while (head < mineLines.length && head < theirsLines.length && mineLines[head] === theirsLines[head]) head += 1;
  let tail = 0;
  while (
    tail < mineLines.length - head &&
    tail < theirsLines.length - head &&
    mineLines[mineLines.length - 1 - tail] === theirsLines[theirsLines.length - 1 - tail]
  ) {
    tail += 1;
  }

  const ids = new Map<string, number>();
  const toIds = (lines: readonly string[]) => {
    const out = new Int32Array(lines.length);
    lines.forEach((line, i) => {
      let id = ids.get(line);
      if (id === undefined) {
        id = ids.size;
        ids.set(line, id);
      }
      out[i] = id;
    });
    return out;
  };
  const lineDiff = diffSequences(
    toIds(mineLines.slice(head, mineLines.length - tail)),
    toIds(theirsLines.slice(head, theirsLines.length - tail)),
    MAX_LINE_EDITS,
  );

  let precise = lineDiff.precise;
  const budget = { units: MAX_TOTAL_MARK_UNITS };
  const hunks = lineDiff.ranges.map((range): DiffHunk => {
    const r = { aFrom: range.aFrom + head, aTo: range.aTo + head, bFrom: range.bFrom + head, bTo: range.bTo + head };
    const marks = diffMarks(mineLines, r.aFrom, r.aTo, theirsLines, r.bFrom, r.bTo, budget);
    if (!marks) precise = false;
    return {
      mineFrom: r.aFrom,
      mineTo: r.aTo,
      theirsFrom: r.bFrom,
      theirsTo: r.bTo,
      mineMarks: marks?.a ?? null,
      theirsMarks: marks?.b ?? null,
    };
  });

  return { mineLines, theirsLines, hunks, precise };
}

/** 開いた直後の選択。すべて「自分」（ADR-038 §3）。 */
export function initialSelection(diff: ConflictDiff): HunkChoice[] {
  return diff.hunks.map(() => "mine");
}

/** すべてのかたまりを同じ側にする（「すべて自分の版」「すべて外部の版」）。 */
export function selectAll(diff: ConflictDiff, choice: HunkChoice): HunkChoice[] {
  return diff.hunks.map(() => choice);
}

/** 1 つのかたまりの選択を変える。範囲外の index は何もしない。 */
export function setChoice(
  selection: readonly HunkChoice[],
  index: number,
  choice: HunkChoice,
): HunkChoice[] {
  if (index < 0 || index >= selection.length) return [...selection];
  return selection.map((c, i) => (i === index ? choice : c));
}

/** 1 つのかたまりの「自分 / 外部」を入れ替える（`Enter`）。 */
export function toggleChoice(selection: readonly HunkChoice[], index: number): HunkChoice[] {
  const current = selection[index];
  if (current === undefined) return [...selection];
  return setChoice(selection, index, current === "mine" ? "theirs" : "mine");
}

/**
 * 前後のかたまりへ移る（`Alt+↑` / `Alt+↓`）。端で止まり、回り込まない。
 * まだどれも選んでいない（null）なら、下へは最初、上へは最後のかたまり。かたまりが無ければ null。
 */
export function stepHunk(current: number | null, delta: 1 | -1, count: number): number | null {
  if (count <= 0) return null;
  if (current === null) return delta > 0 ? 0 : count - 1;
  return Math.min(count - 1, Math.max(0, current + delta));
}

/** 外部の版を選んだかたまりの数。 */
export function countTheirs(selection: readonly HunkChoice[]): number {
  return selection.filter((c) => c === "theirs").length;
}

/**
 * 選択どおりに結果の本文を組み立てる（LF・BOM なし）。
 * すべて「自分」なら正規化した自分の版と、すべて「外部」なら正規化した外部の版と、同じ文字列になる。
 */
export function assembleResult(diff: ConflictDiff, selection: readonly HunkChoice[]): string {
  if (selection.length !== diff.hunks.length) {
    throw new Error(`選択の数（${selection.length}）がかたまりの数（${diff.hunks.length}）と合わない`);
  }
  const out: string[] = [];
  let pos = 0;
  diff.hunks.forEach((hunk, i) => {
    for (let l = pos; l < hunk.mineFrom; l += 1) out.push(diff.mineLines[l]!);
    if (selection[i] === "theirs") {
      for (let l = hunk.theirsFrom; l < hunk.theirsTo; l += 1) out.push(diff.theirsLines[l]!);
    } else {
      for (let l = hunk.mineFrom; l < hunk.mineTo; l += 1) out.push(diff.mineLines[l]!);
    }
    pos = hunk.mineTo;
  });
  for (let l = pos; l < diff.mineLines.length; l += 1) out.push(diff.mineLines[l]!);
  return out.join("\n");
}

// ---- 内部: 差分の計算 ----

interface Range {
  aFrom: number;
  aTo: number;
  bFrom: number;
  bTo: number;
}

/**
 * 2 つの列の違う範囲を返す（Myers 1986, O((N+M)D)）。共通の先頭・末尾は先に外す。
 * 編集の数が maxEdits を超えたら、外したあとの範囲全体を 1 つにまとめて precise: false。
 */
function diffSequences(
  a: Int32Array,
  b: Int32Array,
  maxEdits: number,
): { ranges: Range[]; precise: boolean } {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  if (start === endA && start === endB) return { ranges: [], precise: true };
  if (start === endA || start === endB) {
    return { ranges: [{ aFrom: start, aTo: endA, bFrom: start, bTo: endB }], precise: true };
  }

  const matches = myersMatches(a, start, endA, b, start, endB, maxEdits);
  if (!matches) {
    return { ranges: [{ aFrom: start, aTo: endA, bFrom: start, bTo: endB }], precise: false };
  }

  // 一致した組の間の隙間が、違う範囲になる。
  const ranges: Range[] = [];
  let x = start;
  let y = start;
  const flush = (nx: number, ny: number) => {
    if (nx > x || ny > y) ranges.push({ aFrom: x, aTo: nx, bFrom: y, bTo: ny });
  };
  for (let i = 0; i < matches.length; i += 2) {
    const mx = matches[i]!;
    const my = matches[i + 1]!;
    flush(mx, my);
    x = mx + 1;
    y = my + 1;
  }
  flush(endA, endB);
  return { ranges, precise: true };
}

/** 一致した位置の組 [x0, y0, x1, y1, ...]（昇順）。上限を超えたら null。 */
function myersMatches(
  a: Int32Array,
  aFrom: number,
  aTo: number,
  b: Int32Array,
  bFrom: number,
  bTo: number,
  maxEdits: number,
): number[] | null {
  const n = aTo - aFrom;
  const m = bTo - bFrom;
  const limit = Math.min(maxEdits, n + m);
  const off = limit + 1;
  const v = new Int32Array(2 * limit + 3);
  v[off + 1] = 0;
  // trace[d] は深さ d を始める前の v のうち k ∈ [-d-1, d+1] の部分。
  const trace: Int32Array[] = [];

  for (let d = 0; d <= limit; d += 1) {
    trace.push(v.slice(off - d - 1, off + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && v[off + k - 1]! < v[off + k + 1]!) ? v[off + k + 1]! : v[off + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[aFrom + x] === b[bFrom + y]) {
        x += 1;
        y += 1;
      }
      v[off + k] = x;
      if (x >= n && y >= m) return backtrack(trace, d, n, m, aFrom, bFrom);
    }
  }
  return null;
}

function backtrack(
  trace: Int32Array[],
  depth: number,
  n: number,
  m: number,
  aFrom: number,
  bFrom: number,
): number[] {
  const reversed: number[] = [];
  let x = n;
  let y = m;
  for (let d = depth; d > 0; d -= 1) {
    const prev = trace[d]!;
    const at = (k: number) => prev[k + d + 1]!;
    const k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const prevX = at(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x -= 1;
      y -= 1;
      reversed.push(bFrom + y, aFrom + x);
    }
    x = prevX;
    y = prevY;
  }
  while (x > 0 && y > 0) {
    x -= 1;
    y -= 1;
    reversed.push(bFrom + y, aFrom + x);
  }
  return reversed.reverse();
}

let segmenter: Intl.Segmenter | null = null;

/**
 * 書記素ごとの開始位置（UTF-16）。末尾に text.length を足す。
 * limit を超えたら、その場で区切るのをやめて null（区切った数は budget から差し引く）。
 */
function graphemeStarts(text: string, limit: number, budget: { units: number }): number[] | null {
  segmenter ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
  const starts: number[] = [];
  for (const s of segmenter.segment(text)) {
    if (starts.length >= limit) {
      budget.units -= starts.length;
      return null;
    }
    starts.push(s.index);
  }
  budget.units -= starts.length;
  starts.push(text.length);
  return starts;
}

/** 行の範囲を `\n` でつないだときの長さ（つながずに求める）。 */
function joinedLength(lines: readonly string[], from: number, to: number): number {
  let length = Math.max(0, to - from - 1);
  for (let l = from; l < to; l += 1) length += lines[l]!.length;
  return length;
}

/**
 * かたまりの中の文字単位の違い。大きすぎる・違いが多すぎる・予算を使い切ったときは null。
 * 片側が空なら、書記素に分けずにもう片側の全体を違いとする。
 */
function diffMarks(
  aLines: readonly string[],
  aFrom: number,
  aTo: number,
  bLines: readonly string[],
  bFrom: number,
  bTo: number,
  budget: { units: number },
): { a: TextRange[]; b: TextRange[] } | null {
  const aLength = joinedLength(aLines, aFrom, aTo);
  const bLength = joinedLength(bLines, bFrom, bTo);
  if (aFrom === aTo || bFrom === bTo) {
    return {
      a: aFrom === aTo || aLength === 0 ? [] : [{ from: 0, to: aLength }],
      b: bFrom === bTo || bLength === 0 ? [] : [{ from: 0, to: bLength }],
    };
  }
  const limit = Math.min(MAX_MARK_UNITS, budget.units);
  // 書記素の数は UTF-16 の長さ以下で、ふつうの文章ではほぼ同じ。上限の 2 倍を超える長さは、つなぐ前・区切る前に外す
  //（平均 2 単位を超える書記素だけの文は絵文字の羅列くらいで、文字単位を出さなくても困らない）。
  if (limit <= 0 || aLength > MAX_MARK_UNITS * 2 || bLength > MAX_MARK_UNITS * 2) return null;

  const aText = aLines.slice(aFrom, aTo).join("\n");
  const aStarts = graphemeStarts(aText, limit, budget);
  if (!aStarts) return null;
  const bText = bLines.slice(bFrom, bTo).join("\n");
  const bStarts = graphemeStarts(bText, Math.min(MAX_MARK_UNITS, Math.max(0, budget.units)), budget);
  if (!bStarts) return null;

  const ids = new Map<string, number>();
  const toIds = (text: string, starts: number[]) => {
    const out = new Int32Array(starts.length - 1);
    for (let i = 0; i < out.length; i += 1) {
      const g = text.slice(starts[i], starts[i + 1]);
      let id = ids.get(g);
      if (id === undefined) {
        id = ids.size;
        ids.set(g, id);
      }
      out[i] = id;
    }
    return out;
  };
  const result = diffSequences(toIds(aText, aStarts), toIds(bText, bStarts), MAX_MARK_EDITS);
  if (!result.precise) return null;

  const a: TextRange[] = [];
  const b: TextRange[] = [];
  for (const r of result.ranges) {
    if (r.aTo > r.aFrom) a.push({ from: aStarts[r.aFrom]!, to: aStarts[r.aTo]! });
    if (r.bTo > r.bFrom) b.push({ from: bStarts[r.bFrom]!, to: bStarts[r.bTo]! });
  }
  return { a, b };
}
