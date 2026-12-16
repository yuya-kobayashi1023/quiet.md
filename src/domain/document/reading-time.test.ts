import { describe, expect, it } from "vitest";
import {
  calculateReadingTime,
  ENGLISH_WORDS_PER_MINUTE,
  formatReadingTime,
  JAPANESE_CHARS_PER_MINUTE,
} from "./reading-time";

describe("reading-time", () => {
  it("AC-C-27: 空文書は 0 文字・0 分になる", () => {
    const empty = calculateReadingTime("");
    expect(empty).toEqual({
      scope: "document",
      characters: 0,
      japaneseChars: 0,
      englishWords: 0,
      minutes: 0,
    });
    expect(formatReadingTime(empty)).toBe("0 文字 · 読了目安 0 分");

    const whitespaceOnly = calculateReadingTime("   \n\t\r\n　 ");
    expect(whitespaceOnly.characters).toBe(0);
    expect(whitespaceOnly.minutes).toBe(0);
    expect(formatReadingTime(whitespaceOnly)).toBe("0 文字 · 読了目安 0 分");
  });

  it("AC-C-27: 非空の選択範囲があれば全文ではなく選択範囲だけを集計する", () => {
    const doc = [
      "---",
      "title: 全文タイトル",
      "---",
      "",
      "あ".repeat(1000),
      "",
      "い".repeat(500),
    ].join("\n");
    const selection = "い".repeat(500);

    const stats = calculateReadingTime(doc, selection);
    expect(stats.scope).toBe("selection");
    expect(stats.characters).toBe(500);
    expect(stats.japaneseChars).toBe(500);
    expect(stats.englishWords).toBe(0);
    expect(stats.minutes).toBe(1);
    expect(formatReadingTime(stats)).toBe("選択範囲: 500 文字 · 読了目安 約 1 分");

    // 選択が空文字列のときは文書全体へフォールバックする。
    const fallback = calculateReadingTime(doc, "");
    expect(fallback.scope).toBe("document");
    expect(fallback.characters).toBe(1500);
    expect(fallback.minutes).toBe(3);
  });

  it("AC-C-27: 日本語と英語が混在する本文はそれぞれの読了時間を合算する", () => {
    const ja = "あ".repeat(JAPANESE_CHARS_PER_MINUTE / 2); // 250 文字 = 0.5 分
    const en = Array.from({ length: ENGLISH_WORDS_PER_MINUTE / 2 }, () => "quiet").join(" "); // 100 語 = 0.5 分
    const text = `${ja}\n\n${en}`;

    const stats = calculateReadingTime(text);
    expect(stats.scope).toBe("document");
    expect(stats.japaneseChars).toBe(250);
    expect(stats.englishWords).toBe(100);
    expect(stats.characters).toBe(250 + 100 * 5);
    expect(stats.minutes).toBeCloseTo(1, 5);
    expect(formatReadingTime(stats)).toBe("750 文字 · 読了目安 約 1 分");

    // アポストロフィ・ハイフンを含む語は 1 語、単独のハイフンや水平線 --- は語数に数えない。
    const mixed = calculateReadingTime("Quiet don't over-complicate --- 日本語、です。");
    expect(mixed.englishWords).toBe(3);
    expect(mixed.japaneseChars).toBe(7);
    expect(formatReadingTime(mixed)).toBe("35 文字 · 読了目安 1 分未満");
  });

  it("AC-C-27: コードブロックを含む本文も空白を除いた文字数と読了時間を安定して集計する", () => {
    const doc = [
      "導入の文章です。",
      "",
      "```ts",
      "const greeting = 'hello world';",
      "// 日本語コメント",
      "---",
      "```",
      "",
      "締めの文章です。",
    ].join("\n");

    const stats = calculateReadingTime(doc);
    // 空白と改行を除いた全文字数と一致する。
    expect(stats.characters).toBe(doc.replace(/\s/g, "").length);
    // 日本語: 「導入の文章です。」(8) + 「日本語コメント」(7) + 「締めの文章です。」(8) = 23
    expect(stats.japaneseChars).toBe(23);
    // 英語語: ts, const, greeting, hello, world = 5（コードブロック内の --- は数えない）
    expect(stats.englishWords).toBe(5);
    expect(stats.minutes).toBeCloseTo(23 / 500 + 5 / 200, 5);
    expect(formatReadingTime(stats)).toBe(`${stats.characters} 文字 · 読了目安 1 分未満`);
  });

  it("AC-C-27: 先頭の YAML Front Matter は文字数にも読了時間にも含めない", () => {
    const body = "あ".repeat(1000);
    const withFm = [
      "---",
      "title: Designing quieter software",
      "tags:",
      "  - design",
      "  - 日本語タグ",
      "status: draft",
      "---",
      "",
      body,
    ].join("\n");

    const stats = calculateReadingTime(withFm);
    expect(stats.characters).toBe(1000);
    expect(stats.japaneseChars).toBe(1000);
    expect(stats.englishWords).toBe(0);
    expect(stats.minutes).toBe(2);
    expect(formatReadingTime(stats)).toBe("1,000 文字 · 読了目安 約 2 分");

    // Front Matter のみで本文が空の文書は 0 文字・0 分。
    const onlyFm = "---\ntitle: Only metadata\n---\n";
    const emptyBodyStats = calculateReadingTime(onlyFm);
    expect(emptyBodyStats.characters).toBe(0);
    expect(emptyBodyStats.minutes).toBe(0);
    expect(formatReadingTime(emptyBodyStats)).toBe("0 文字 · 読了目安 0 分");
  });

  it("AC-C-27: 選択範囲に水平線 --- が含まれていても Front Matter として誤除外しない", () => {
    const doc = "# 見出し\n\n---\n\n段落の本文\n\n---\n";
    const selected = "---\n\n段落の本文\n\n---";
    const stats = calculateReadingTime(doc, selected);
    expect(stats.scope).toBe("selection");
    expect(stats.japaneseChars).toBe(5);
    expect(stats.characters).toBe(11);
  });
});
