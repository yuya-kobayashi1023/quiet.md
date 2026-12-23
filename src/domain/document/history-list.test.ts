import { describe, expect, it } from "vitest";
import { buildCompareModel } from "./compare-view";
import { computeConflictDiff } from "./conflict-diff";
import { charDelta, formatCharDelta, historyWhen, versionName } from "./history-list";

const NOW = new Date(2026, 0, 2, 12, 0).getTime();
const at = (...args: [number, number, number, number, number]) => new Date(...args).getTime();

describe("版の時刻", () => {
  it("近いものは相対、離れるほど日付で出す", () => {
    expect(historyWhen(NOW - 30_000, NOW)).toBe("たった今");
    expect(historyWhen(NOW - 3 * 60_000, NOW)).toBe("3 分前");
    expect(historyWhen(at(2026, 0, 2, 10, 5), NOW)).toBe("今日 10:05");
    expect(historyWhen(at(2026, 0, 1, 18, 40), NOW)).toBe("昨日 18:40");
    expect(historyWhen(at(2025, 11, 14, 9, 12), NOW)).toBe("2025/12/14 09:12");
    expect(historyWhen(at(2026, 0, 3, 9, 12), NOW)).toBe("1/3 09:12");
  });

  it("日付が変わった直後でも、1 時間未満なら相対で出す", () => {
    const midnight = at(2026, 0, 2, 0, 5);
    expect(historyWhen(midnight - 10 * 60_000, midnight)).toBe("10 分前");
  });

  it("見出しに使う呼び名にする", () => {
    expect(versionName(NOW - 3 * 60_000, NOW)).toBe("3 分前の版");
    expect(versionName(at(2026, 0, 2, 10, 5), NOW)).toBe("今日 10:05 の版");
  });
});

describe("今の内容との字数の差", () => {
  const delta = (mine: string, theirs: string) => formatCharDelta(charDelta(buildCompareModel(computeConflictDiff(mine, theirs))));

  it.each([
    ["同じ", "あ\nい", "あ\nい", "+0 / −0 字"],
    ["行の中の 1 字", "今日は晴れ。\n次", "今日は雨れ。\n次", "+1 / −1 字"],
    ["行の中の追記", "今日は晴れ\n次", "今日は晴れです\n次", "+2 / −0 字"],
    ["版にだけある行（改行は数えない）", "頭\n尾", "頭\n足した行\nもう一つ\n尾", "+8 / −0 字"],
    ["行ごと違う", "abc\n尾", "かきくけこ\n尾", "+5 / −3 字"],
    ["サロゲートペアも 1 字", "頭\n尾", "頭\n😀\n尾", "+1 / −0 字"],
    ["離れた 2 か所", "あ1\n同じ\n同じ2\nい", "あ2\n同じ\n同じ2\nいう", "+2 / −1 字"],
  ])("%s", (_, mine, theirs, expected) => {
    expect(delta(mine, theirs)).toBe(expected);
  });
});
