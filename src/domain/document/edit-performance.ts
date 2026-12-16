/**
 * 長文 Markdown 編集の適応デバウンスとゼロ割当テキスト集計（純粋ロジック）。
 *
 * UI / CodeMirror / React に依存せず、単体テストで決定論的に検証できる形に閉じ込める。
 *
 * 方針:
 * - 通常サイズ（15,000 文字未満 ≒ 300〜400 行未満）は遅延 0ms で即時性を落とさない
 * - 長文では文書サイズに応じて Preview / 統計の更新デバウンスを段階的に広げる
 * - 文字数・語数カウントは正規表現による巨大文字列・配列の生成を避け、ゼロ割当で走査する
 */

export const SHORT_DOC_THRESHOLD = 15_000;
export const MEDIUM_DOC_THRESHOLD = 60_000;
export const LARGE_DOC_THRESHOLD = 200_000;

/**
 * Preview / TOC の更新デバウンス（ms）。
 *
 * 通常サイズの文書は 0ms（即時更新）を維持し、長文になるほど連続入力中の再パースを抑える。
 */
export function previewDelayMs(length: number): number {
  if (length < SHORT_DOC_THRESHOLD) return 0;
  if (length < MEDIUM_DOC_THRESHOLD) return 150;
  if (length < LARGE_DOC_THRESHOLD) return 300;
  return 450;
}

/**
 * StatusBar の文字数・語数集計の更新デバウンス（ms）。
 *
 * 通常サイズの文書は 0ms（即時更新）。
 */
export function derivedStatsDelayMs(length: number): number {
  if (length < SHORT_DOC_THRESHOLD) return 0;
  if (length < MEDIUM_DOC_THRESHOLD) return 150;
  if (length < LARGE_DOC_THRESHOLD) return 250;
  return 350;
}

function isWhitespaceCode(code: number): boolean {
  if (code <= 32) {
    return code === 32 || (code >= 9 && code <= 13);
  }
  if (code < 0xa0) return false;
  return (
    code === 0xa0 ||
    code === 0x3000 ||
    code === 0xfeff ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x1680
  );
}

/**
 * 空白と改行を除いた文字数（AUTO-012 / U-030）。
 * `body.replace(/\s/g, "").length` と同値だが、中間文字列を確保しない。
 */
export function countCharacters(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (!isWhitespaceCode(text.charCodeAt(i))) count++;
  }
  return count;
}

/**
 * 語数カウント（英数字・`'_-` の連なりを 1 語、CJK かな・漢字を 1 文字 1 語）。
 * `(body.trim().match(/[A-Za-z0-9_'-]+|[぀-ヿ㐀-鿿]/g) ?? []).length` と同値だが、
 * 配列や部分文字列を確保しない。
 */
export function countWords(text: string): number {
  let count = 0;
  let inWord = false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      (code >= 48 && code <= 57) ||
      code === 95 ||
      code === 39 ||
      code === 45
    ) {
      if (!inWord) {
        count++;
        inWord = true;
      }
    } else {
      inWord = false;
      if ((code >= 0x3040 && code <= 0x30ff) || (code >= 0x3400 && code <= 0x9fff)) {
        count++;
      }
    }
  }
  return count;
}
