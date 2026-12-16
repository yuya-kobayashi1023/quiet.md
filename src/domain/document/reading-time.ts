/**
 * 文字数と読了時間の集計（純粋ロジック）。
 *
 * - 対象は非空の選択範囲があればその範囲、無ければ Front Matter を除いた本文全体。
 * - 文字数は空白と改行を除いた文字数（AUTO-012 / U-030 の countCharacters と同じ基準）。
 * - 読了時間は日本語文字 500 文字/分、英語単語 200 語/分を合算する。
 */

import { countCharacters } from "./edit-performance";
import { detectFrontmatter } from "./frontmatter-slice";

export const JAPANESE_CHARS_PER_MINUTE = 500;
export const ENGLISH_WORDS_PER_MINUTE = 200;

export type ReadingTimeScope = "document" | "selection";

export interface ReadingTimeStats {
  scope: ReadingTimeScope;
  /** 空白と改行を除いた文字数。 */
  characters: number;
  /** 読了時間計算に使った日本語文字数（ひらがな・カタカナ・漢字・全角記号等）。 */
  japaneseChars: number;
  /** 読了時間計算に使った英語単語数。 */
  englishWords: number;
  /** 合算した生の読了時間（分）。 */
  minutes: number;
}

function isWordCore(cp: number): boolean {
  if ((cp >= 65 && cp <= 90) || (cp >= 97 && cp <= 122) || (cp >= 48 && cp <= 57)) {
    return true;
  }
  return cp >= 0x00c0 && cp <= 0x024f && cp !== 0x00d7 && cp !== 0x00f7;
}

function isWordJoiner(cp: number): boolean {
  return cp === 39 || cp === 0x2019 || cp === 45 || cp === 95;
}

function isJapaneseChar(cp: number): boolean {
  return (
    // CJK 記号・句読点（全角空白 U+3000 は除く）
    (cp >= 0x3001 && cp <= 0x303f) ||
    // ひらがな・カタカナ（長音符ーを含む）
    (cp >= 0x3040 && cp <= 0x30ff) ||
    // CJK 統合漢字（拡張 A を含む）
    (cp >= 0x3400 && cp <= 0x9fff) ||
    // CJK 互換漢字
    (cp >= 0xf900 && cp <= 0xfaff) ||
    // 全角英数・記号
    (cp >= 0xff01 && cp <= 0xff60) ||
    // 半角カタカナ
    (cp >= 0xff65 && cp <= 0xff9f) ||
    // CJK 統合漢字拡張 B 以降
    (cp >= 0x20000 && cp <= 0x2fa1f)
  );
}

/**
 * 本文（または選択範囲）の文字数と読了時間を計算する。
 *
 * `selection` が非空文字列なら選択範囲を対象とし、空・未指定なら
 * `text` から先頭の YAML Front Matter を除いた本文全体を対象とする。
 */
export function calculateReadingTime(text: string, selection?: string | null): ReadingTimeStats {
  const hasSelection = selection != null && selection.length > 0;
  const scope: ReadingTimeScope = hasSelection ? "selection" : "document";
  const target = hasSelection ? selection : detectFrontmatter(text).body;

  const characters = countCharacters(target);
  let japaneseChars = 0;
  let englishWords = 0;
  let inWord = false;

  for (let i = 0; i < target.length; ) {
    const cp = target.codePointAt(i) ?? 0;
    const step = cp > 0xffff ? 2 : 1;

    if (isWordCore(cp)) {
      if (!inWord) {
        englishWords++;
        inWord = true;
      }
    } else if (inWord && isWordJoiner(cp)) {
      const nextIndex = i + step;
      const nextCp = nextIndex < target.length ? (target.codePointAt(nextIndex) ?? 0) : 0;
      if (!isWordCore(nextCp)) {
        inWord = false;
      }
    } else {
      inWord = false;
      if (isJapaneseChar(cp)) {
        japaneseChars++;
      }
    }

    i += step;
  }

  const minutes =
    japaneseChars / JAPANESE_CHARS_PER_MINUTE + englishWords / ENGLISH_WORDS_PER_MINUTE;

  return {
    scope,
    characters,
    japaneseChars,
    englishWords,
    minutes,
  };
}

/**
 * 集計結果を Toast 向けの簡潔な日本語文言へ整形する。
 */
export function formatReadingTime(stats: ReadingTimeStats): string {
  const chars = `${stats.characters.toLocaleString("ja-JP")} 文字`;
  let duration: string;
  if (stats.characters === 0) {
    duration = "0 分";
  } else if (stats.minutes < 1) {
    duration = "1 分未満";
  } else {
    duration = `約 ${Math.round(stats.minutes)} 分`;
  }
  const prefix = stats.scope === "selection" ? "選択範囲: " : "";
  return `${prefix}${chars} · 読了目安 ${duration}`;
}
