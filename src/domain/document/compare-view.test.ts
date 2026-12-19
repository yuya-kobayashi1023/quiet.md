import { describe, expect, it } from "vitest";
import { assembleResult, computeConflictDiff } from "./conflict-diff";
import { assembleFromModel, buildCompareModel, LINE_MINE, LINE_SAME, LINE_THEIRS, type CompareModel } from "./compare-view";

function model(mine: string, theirs: string): CompareModel {
  return buildCompareModel(computeConflictDiff(mine, theirs));
}

function lines(m: CompareModel): string[] {
  return m.text.split("\n");
}

function markedText(m: CompareModel, side: "mine" | "theirs"): string[] {
  return m.marks.filter((r) => r.side === side).map((r) => m.text.slice(r.from, r.to));
}

const numbered = (n: number, prefix = "行") => Array.from({ length: n }, (_, i) => `${prefix}${i + 1}`);

describe("1 列の本文（自分の版を基準に、外部の行を差し込む）", () => {
  it("かたまりの位置で、自分の行のすぐ後ろに外部の行が並ぶ", () => {
    const m = model("一\n二\n三", "一\n弐\n三");
    expect(lines(m)).toEqual(["一", "二", "弐", "三"]);
    expect(m.kinds).toEqual([LINE_SAME, LINE_MINE, LINE_THEIRS, LINE_SAME]);
    expect(m.hunkLines).toEqual([1]);
    expect(m.count).toBe(1);
  });

  it("片方だけの追加・削除", () => {
    const added = model("一\n三", "一\n二\n三");
    expect(lines(added)).toEqual(["一", "二", "三"]);
    expect(added.kinds).toEqual([LINE_SAME, LINE_THEIRS, LINE_SAME]);

    const removed = model("一\n二\n三", "一\n三");
    expect(removed.kinds).toEqual([LINE_SAME, LINE_MINE, LINE_SAME]);
  });

  it("行の中の違う文字は、1 列の本文の位置に写す（日本語・絵文字）", () => {
    const m = model("前\n吾輩は猫である🐱\n後", "前\n吾輩は犬である🐶\n後");
    expect(markedText(m, "mine")).toEqual(["猫", "🐱"]);
    expect(markedText(m, "theirs")).toEqual(["犬", "🐶"]);
  });

  it("複数行のかたまりでも、2 行目以降の文字の位置がずれない", () => {
    const m = model("a\nxx1\nxx2\nb", "a\nxx1\nyy2\nzz3\nb");
    for (const side of ["mine", "theirs"] as const) {
      for (const r of m.marks.filter((x) => x.side === side)) {
        expect(m.text.slice(r.from, r.to)).not.toContain("x1");
      }
    }
    expect(markedText(m, "theirs").join("")).toContain("yy");
  });

  it("違いが無ければかたまりも折りたたみも無い", () => {
    const m = model(numbered(50).join("\n"), numbered(50).join("\n"));
    expect(m.count).toBe(0);
    expect(m.folds).toEqual([]);
    expect(lines(m)).toHaveLength(50);
  });

  it("空どうし", () => {
    const m = model("", "");
    expect(m.text).toBe("");
    expect(m.kinds).toEqual([LINE_SAME]);
  });
});

describe("違いの無い長い範囲の折りたたみ（前後 3 行を残す）", () => {
  it("先頭と末尾は、かたまりの側の 3 行だけ残す", () => {
    const mine = numbered(20);
    const theirs = [...mine];
    theirs[9] = "変更";
    const m = model(mine.join("\n"), theirs.join("\n"));
    // 行1〜行10 の前（0..8）の 9 行のうち、最後の 3 行（6..8）を残す。後ろも同じ。
    expect(m.folds).toEqual([
      { fromLine: 0, toLine: 6 },
      { fromLine: 14, toLine: 21 },
    ]);
    expect(lines(m).slice(6, 9)).toEqual(["行7", "行8", "行9"]);
  });

  it("かたまりの間は、前のかたまりの後 3 行と次のかたまりの前 3 行を残す", () => {
    const mine = numbered(30);
    const theirs = [...mine];
    theirs[2] = "A";
    theirs[25] = "B";
    const m = model(mine.join("\n"), theirs.join("\n"));
    const between = m.folds.find((f) => f.fromLine > m.hunkLines[0]! && f.toLine < m.hunkLines[1]!);
    expect(between).toBeDefined();
    expect(between!.fromLine).toBe(m.hunkLines[0]! + 2 + 3);
    expect(between!.toLine).toBe(m.hunkLines[1]! - 3);
  });

  it("残す行を除いて 2 行未満なら折りたたまない", () => {
    const mine = numbered(9);
    const theirs = [...mine];
    theirs[0] = "A";
    theirs[8] = "B";
    // かたまりの間は 7 行。前後 3 行ずつ残すと 1 行しか畳めないので、畳まない。
    expect(model(mine.join("\n"), theirs.join("\n")).folds).toEqual([]);
  });

  it("折りたたみはかたまりの行を含まない", () => {
    const mine = numbered(200);
    const theirs = mine.map((l, i) => (i % 40 === 7 ? `${l}改` : l));
    const m = model(mine.join("\n"), theirs.join("\n"));
    for (const fold of m.folds) {
      for (let l = fold.fromLine; l < fold.toLine; l += 1) expect(m.kinds[l]).toBe(LINE_SAME);
    }
    expect(m.count).toBe(5);
  });
});

describe("選択どおりの結果（assembleFromModel）", () => {
  const cases: [string, string, string][] = [
    ["行の置き換え", "a\nb\nc", "a\nB\nc"],
    ["片方だけの追加", "a\nc", "a\nb\nc"],
    ["片方だけの削除", "a\nb\nc", "a\nc"],
    ["複数のかたまり", numbered(20).join("\n"), numbered(20).map((l, i) => (i % 7 === 3 ? `${l}改` : l)).join("\n")],
    ["末尾の改行の有無", "a\nb\n", "a\nb"],
    ["空と本文", "", "本文\n2 行目"],
    ["日本語の 1 文字", "吾輩は猫である。\n名前はまだ無い。", "吾輩は犬である。\n名前はまだ無い。"],
  ];
  it.each(cases)("%s: どの選び方でも assembleResult と同じ本文になる", (_name, mine, theirs) => {
    const diff = computeConflictDiff(mine, theirs);
    const m = buildCompareModel(diff);
    const n = diff.hunks.length;
    for (let mask = 0; mask < 1 << Math.min(n, 4); mask += 1) {
      const selection = diff.hunks.map((_, i) => ((mask >> i) & 1 ? "theirs" : "mine") as "mine" | "theirs");
      expect(assembleFromModel(m, selection)).toBe(assembleResult(diff, selection));
    }
  });

  it("選択の数が合わなければ組み立てない", () => {
    const m = model("a", "b");
    expect(() => assembleFromModel(m, [])).toThrow();
  });
});
