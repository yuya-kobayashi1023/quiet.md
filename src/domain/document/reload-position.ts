/**
 * ディスクから読み直した本文へ、読み直す前のカーソル・選択を写す（ADR-033）。
 *
 * 読み直しでは Editor を作り直す（`loadId`、AUTO-058）。作り直した Editor は新しい本文から
 * 始まるので、前の選択をここで新しい本文上の位置へ置き換えて渡す。
 *
 * 差分は「前後の共通部分」だけで見る。外部の変更は 1 か所であることが多く、
 * それより前の位置はそのまま、後ろの位置は長さの差だけずらせば同じ文字の上に戻る。
 * 変わった範囲の中にあった位置は、先頭からの距離を保ったまま、変わった範囲の終わりを
 * 越えないように丸める（全体が書き換わっても、だいたい同じ辺りに残る）。
 * 結果は常に `0..after.length` に収まる。
 */

export interface CarriedRange {
  anchor: number;
  head: number;
}

/** 前後で一致する先頭と末尾の長さ（UTF-16 単位）。サロゲートペアの途中では切らない。 */
function commonEnds(before: string, after: string): { prefix: number; suffix: number } {
  const limit = Math.min(before.length, after.length);
  let prefix = 0;
  while (prefix < limit && before.charCodeAt(prefix) === after.charCodeAt(prefix)) prefix++;
  if (prefix > 0 && prefix < limit && isHighSurrogate(before.charCodeAt(prefix - 1))) prefix--;

  let suffix = 0;
  const rest = limit - prefix;
  while (
    suffix < rest &&
    before.charCodeAt(before.length - 1 - suffix) === after.charCodeAt(after.length - 1 - suffix)
  )
    suffix++;
  if (suffix > 0 && suffix < rest && isLowSurrogate(after.charCodeAt(after.length - suffix))) suffix--;
  return { prefix, suffix };
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function mapWith(
  ends: { prefix: number; suffix: number },
  before: string,
  after: string,
  pos: number,
): number {
  const clamped = Math.min(Math.max(0, pos), before.length);
  if (clamped <= ends.prefix) return clamped;
  if (clamped >= before.length - ends.suffix) return clamped + (after.length - before.length);
  const inside = Math.min(clamped, after.length - ends.suffix);
  return inside > ends.prefix && isLowSurrogate(after.charCodeAt(inside)) ? inside - 1 : inside;
}

/** 1 つの位置を写す。 */
export function mapPositionAcrossReload(before: string, after: string, pos: number): number {
  return mapWith(commonEnds(before, after), before, after, pos);
}

/** 選択範囲（複数可）を写す。向き（anchor / head）は保つ。 */
export function mapRangesAcrossReload(
  before: string,
  after: string,
  ranges: readonly CarriedRange[],
): CarriedRange[] {
  const ends = commonEnds(before, after);
  return ranges.map(({ anchor, head }) => ({
    anchor: mapWith(ends, before, after, anchor),
    head: mapWith(ends, before, after, head),
  }));
}
