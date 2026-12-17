import { describe, expect, it } from "vitest";
import {
  assembleResult,
  computeConflictDiff,
  countTheirs,
  initialSelection,
  MAX_LINE_EDITS,
  normalizeForDiff,
  selectAll,
  setChoice,
  stepHunk,
  toggleChoice,
  type ConflictDiff,
  type DiffHunk,
  type HunkChoice,
} from "./conflict-diff";
import { generateLargeMarkdown } from "./large-doc-fixture";

/** すべて自分 → 自分の版、すべて外部 → 外部の版、になることを確かめる（どの入力でも成り立つべき性質）。 */
function expectRoundTrip(mine: string, theirs: string): ConflictDiff {
  const diff = computeConflictDiff(mine, theirs);
  expect(assembleResult(diff, initialSelection(diff))).toBe(normalizeForDiff(mine));
  expect(assembleResult(diff, selectAll(diff, "theirs"))).toBe(normalizeForDiff(theirs));
  return diff;
}

function hunkText(diff: ConflictDiff, hunk: DiffHunk, side: "mine" | "theirs"): string {
  return side === "mine"
    ? diff.mineLines.slice(hunk.mineFrom, hunk.mineTo).join("\n")
    : diff.theirsLines.slice(hunk.theirsFrom, hunk.theirsTo).join("\n");
}

function marked(diff: ConflictDiff, hunk: DiffHunk, side: "mine" | "theirs"): string[] {
  const text = hunkText(diff, hunk, side);
  const marks = side === "mine" ? hunk.mineMarks : hunk.theirsMarks;
  return (marks ?? []).map((r) => text.slice(r.from, r.to));
}

describe("AC-T-2: 行のかたまりと文字単位の違い", () => {
  it("同じ本文ならかたまりは無い", () => {
    const diff = expectRoundTrip("# 見出し\n\n本文\n", "# 見出し\n\n本文\n");
    expect(diff.hunks).toEqual([]);
    expect(diff.precise).toBe(true);
  });

  it("空どうし・片方だけ空", () => {
    expect(expectRoundTrip("", "").hunks).toEqual([]);

    const added = expectRoundTrip("", "a\nb");
    expect(added.hunks).toHaveLength(1);
    expect(added.hunks[0]).toMatchObject({ mineFrom: 0, mineTo: 1, theirsFrom: 0, theirsTo: 2 });

    const removed = expectRoundTrip("a\nb\n", "");
    expect(removed.hunks).toHaveLength(1);
  });

  it("片方だけの追加は、自分の側が空のかたまりになる", () => {
    const diff = expectRoundTrip("一\n三\n", "一\n二\n三\n");
    expect(diff.hunks).toEqual([
      { mineFrom: 1, mineTo: 1, theirsFrom: 1, theirsTo: 2, mineMarks: [], theirsMarks: [{ from: 0, to: 1 }] },
    ]);
  });

  it("片方だけの削除は、外部の側が空のかたまりになる", () => {
    const diff = expectRoundTrip("一\n二\n三\n", "一\n三\n");
    expect(diff.hunks).toEqual([
      { mineFrom: 1, mineTo: 2, theirsFrom: 1, theirsTo: 1, mineMarks: [{ from: 0, to: 1 }], theirsMarks: [] },
    ]);
  });

  it("離れた違いは別のかたまりになり、間の同じ行は含まない", () => {
    const mine = ["a", "b", "c", "d", "e", "f"].join("\n");
    const theirs = ["a", "B", "c", "d", "E", "f"].join("\n");
    const diff = expectRoundTrip(mine, theirs);
    expect(diff.hunks.map((h) => [h.mineFrom, h.mineTo, h.theirsFrom, h.theirsTo])).toEqual([
      [1, 2, 1, 2],
      [4, 5, 4, 5],
    ]);
  });

  it("日本語の 1 文字の違いを、その 1 文字として示す", () => {
    const diff = expectRoundTrip("今日は晴れでした。\n", "今日は雨でした。\n");
    expect(diff.hunks).toHaveLength(1);
    expect(marked(diff, diff.hunks[0]!, "mine")).toEqual(["晴れ"]);
    expect(marked(diff, diff.hunks[0]!, "theirs")).toEqual(["雨"]);

    const one = expectRoundTrip("吾輩は猫である。", "吾輩は犬である。");
    expect(marked(one, one.hunks[0]!, "mine")).toEqual(["猫"]);
    expect(marked(one, one.hunks[0]!, "theirs")).toEqual(["犬"]);
  });

  it("絵文字（サロゲートペア・ZWJ の結合・肌の色）を途中で割らない", () => {
    const diff = expectRoundTrip("家族👨‍👩‍👧と🐱\n", "家族👨‍👩‍👦と🐶\n");
    expect(marked(diff, diff.hunks[0]!, "mine")).toEqual(["👨‍👩‍👧", "🐱"]);
    expect(marked(diff, diff.hunks[0]!, "theirs")).toEqual(["👨‍👩‍👦", "🐶"]);

    const skin = expectRoundTrip("👍🏻", "👍🏿");
    expect(marked(skin, skin.hunks[0]!, "mine")).toEqual(["👍🏻"]);
  });

  it("結合文字（濁点の合成）も 1 文字として扱う", () => {
    const diff = expectRoundTrip("か\u3099き", "か\u309aき");
    expect(marked(diff, diff.hunks[0]!, "mine")).toEqual(["か\u3099"]);
  });
});

describe("改行コード・BOM・末尾改行", () => {
  it("CRLF と LF の違いだけではかたまりを作らない", () => {
    const diff = expectRoundTrip("a\r\nb\r\n", "a\nb\n");
    expect(diff.hunks).toEqual([]);
  });

  it("BOM の有無だけではかたまりを作らない", () => {
    expect(expectRoundTrip("\ufeff# 題\n", "# 題\n").hunks).toEqual([]);
  });

  it("結果は LF・BOM なし（保存時に文書の lineEnding / hasBom へ戻す）", () => {
    const diff = computeConflictDiff("\ufeffa\r\nb\r\n", "a\r\nB\r\n");
    const result = assembleResult(diff, selectAll(diff, "theirs"));
    expect(result).toBe("a\nB\n");
    expect(result).not.toContain("\r");
    expect(result.charCodeAt(0)).not.toBe(0xfeff);
  });

  it("単独の CR は本文の一部として残す（Rust の read と同じ）", () => {
    expect(normalizeForDiff("a\rb\r\n")).toBe("a\rb\n");
    expect(expectRoundTrip("a\rb", "a\rc").hunks).toHaveLength(1);
  });

  it("BOM は先頭の 1 つだけ外す", () => {
    expect(normalizeForDiff("\ufeff\ufeffa")).toBe("\ufeffa");
  });

  it("末尾改行の有無の違いは、最後の空行のかたまりになり、どちらを選んでも保たれる", () => {
    const diff = expectRoundTrip("a\nb", "a\nb\n");
    expect(diff.hunks).toHaveLength(1);
    expect(diff.hunks[0]).toMatchObject({ mineFrom: 2, mineTo: 2, theirsFrom: 2, theirsTo: 3 });
    expect(assembleResult(diff, ["theirs"])).toBe("a\nb\n");
    expect(assembleResult(diff, ["mine"])).toBe("a\nb");
  });

  it("末尾の行の中身と末尾改行が同時に変わっても組み立てられる", () => {
    expectRoundTrip("a\nb", "a\nc\n");
    expectRoundTrip("a\nb\n", "a\nc");
  });
});

describe("かたまりの選択と結果の組み立て（ADR-038 §3）", () => {
  const mine = ["# 題", "", "一行目", "二行目", "三行目", "", "終わり", ""].join("\n");
  const theirs = ["# 題名", "", "一行目", "二行目（外）", "三行目", "", "おわり", ""].join("\n");

  it("開いた直後はすべて自分", () => {
    const diff = computeConflictDiff(mine, theirs);
    expect(diff.hunks).toHaveLength(3);
    expect(initialSelection(diff)).toEqual(["mine", "mine", "mine"]);
    expect(countTheirs(initialSelection(diff))).toBe(0);
  });

  it("かたまりごとに選んだとおりに組み立てる", () => {
    const diff = computeConflictDiff(mine, theirs);
    const selection = setChoice(initialSelection(diff), 1, "theirs");
    expect(assembleResult(diff, selection)).toBe(
      ["# 題", "", "一行目", "二行目（外）", "三行目", "", "終わり", ""].join("\n"),
    );
    expect(assembleResult(diff, ["theirs", "mine", "theirs"])).toBe(
      ["# 題名", "", "一行目", "二行目", "三行目", "", "おわり", ""].join("\n"),
    );
  });

  it("切り替え（Enter）は自分と外部を入れ替え、元の配列を変えない", () => {
    const before: HunkChoice[] = ["mine", "mine"];
    const after = toggleChoice(before, 1);
    expect(after).toEqual(["mine", "theirs"]);
    expect(before).toEqual(["mine", "mine"]);
    expect(toggleChoice(after, 1)).toEqual(["mine", "mine"]);
  });

  it("範囲外の index は何もしない", () => {
    expect(setChoice(["mine"], 5, "theirs")).toEqual(["mine"]);
    expect(setChoice(["mine"], -1, "theirs")).toEqual(["mine"]);
    expect(toggleChoice(["mine"], 1)).toEqual(["mine"]);
  });

  it("選択の数がかたまりの数と合わなければ組み立てない（取り違えで本文を壊さない）", () => {
    const diff = computeConflictDiff(mine, theirs);
    expect(() => assembleResult(diff, ["mine"])).toThrow();
  });

  it("Alt+↑ / Alt+↓ の移動は端で止まり、回り込まない", () => {
    expect(stepHunk(null, 1, 3)).toBe(0);
    expect(stepHunk(null, -1, 3)).toBe(2);
    expect(stepHunk(0, 1, 3)).toBe(1);
    expect(stepHunk(2, 1, 3)).toBe(2);
    expect(stepHunk(0, -1, 3)).toBe(0);
    expect(stepHunk(null, 1, 0)).toBeNull();
    expect(stepHunk(4, -1, 3)).toBe(2);
  });
});

describe("どんな入力でも、すべて自分 / すべて外部で元に戻る", () => {
  // 乱数は固定の種から作る（決定論的）。
  function rng(seed: number) {
    let s = seed >>> 0;
    return () => {
      s = (s * 1664525 + 1013904223) >>> 0;
      return s / 2 ** 32;
    };
  }
  const pieces = ["a", "b", "あ", "い", "🐱", "👨‍👩‍👧", "\n", "\n", "\r\n", "", " "];

  it("ランダムな 500 組", () => {
    const rand = rng(38);
    const pick = () => pieces[Math.floor(rand() * pieces.length)]!;
    for (let i = 0; i < 500; i += 1) {
      const base = Array.from({ length: Math.floor(rand() * 30) }, pick).join("");
      const edit = (text: string) => {
        // UTF-16 の単位で切って足し引きする。絵文字の途中を壊した入力でも組み立てが元に戻ることを確かめる。
        const chars = text.split("");
        for (let j = 0; j < 3; j += 1) {
          const at = Math.floor(rand() * (chars.length + 1));
          if (rand() < 0.5) chars.splice(at, 1);
          else chars.splice(at, 0, pick());
        }
        return chars.join("");
      };
      const mine = edit(base);
      const theirs = edit(base);
      const diff = expectRoundTrip(mine, theirs);
      // かたまりは重ならず、行の順に並ぶ。
      let lastMine = 0;
      let lastTheirs = 0;
      for (const h of diff.hunks) {
        expect(h.mineFrom).toBeGreaterThanOrEqual(lastMine);
        expect(h.theirsFrom).toBeGreaterThanOrEqual(lastTheirs);
        expect(h.mineTo - h.mineFrom + (h.theirsTo - h.theirsFrom)).toBeGreaterThan(0);
        lastMine = h.mineTo;
        lastTheirs = h.theirsTo;
      }
      // かたまりを 1 つおきに外部にしても、外部の版の行と自分の版の行だけでできている。
      const mixed = diff.hunks.map((_, j): HunkChoice => (j % 2 ? "theirs" : "mine"));
      const lines = new Set([...diff.mineLines, ...diff.theirsLines]);
      for (const line of assembleResult(diff, mixed).split("\n")) expect(lines.has(line)).toBe(true);
    }
  });
});

describe("AC-T-13: 大きな文書でも固まらない", () => {
  function fiveMegabytes(): string {
    let text = generateLargeMarkdown({ sections: 160 });
    let n = 0;
    const parts: string[] = [];
    while (parts.join("").length < 5_000_000) {
      // 節ごとに番号を変えて、実際の文書に近い（同じ行ばかりにならない）本文にする。
      parts.push(text.replace(/Section (\d+)/g, (_, d: string) => `Section ${n}-${d}`));
      n += 1;
    }
    text = parts.join("\n");
    return text.slice(0, 5_000_000);
  }
  const big = fiveMegabytes();
  const lines = big.split("\n");

  function timed(mine: string, theirs: string) {
    const start = performance.now();
    const diff = computeConflictDiff(mine, theirs);
    const ms = performance.now() - start;
    return { diff, ms };
  }

  it("離れたところが少し違う 5 MB は、正確な差分を 2 秒以内に出す", () => {
    const theirs = lines.map((l, i) => (i % 997 === 0 ? `${l}（外部で追記）` : l)).join("\n");
    const { diff, ms } = timed(big, theirs);
    expect(ms).toBeLessThan(2000);
    expect(diff.precise).toBe(true);
    expect(diff.hunks.length).toBeGreaterThan(50);
    expect(assembleResult(diff, selectAll(diff, "theirs"))).toBe(theirs);
    expect(assembleResult(diff, initialSelection(diff))).toBe(big);
  });

  it(`違いが ${MAX_LINE_EDITS} を超える 5 MB は、粗い差分（precise: false）を 2 秒以内に出し、組み立ては正しい`, () => {
    const theirs = lines.map((l, i) => (i % 3 === 0 ? `x${l}` : l)).join("\n");
    const { diff, ms } = timed(big, theirs);
    expect(ms).toBeLessThan(2000);
    expect(diff.precise).toBe(false);
    expect(assembleResult(diff, selectAll(diff, "theirs"))).toBe(theirs);
    expect(assembleResult(diff, initialSelection(diff))).toBe(big);
  });

  it("まったく違う 5 MB でも 2 秒以内に出す", () => {
    const theirs = [...lines].reverse().join("\n");
    const { diff, ms } = timed(big, theirs);
    expect(ms).toBeLessThan(2000);
    expect(assembleResult(diff, selectAll(diff, "theirs"))).toBe(theirs);
  });
});

describe("AC-T-13: 長い行（1 段落 1 行）のかたまりでも固まらない（PR #90 の性能指摘）", () => {
  // 決定論的な長い段落。seed ごとに文字の並びが変わる。
  function paragraph(seed: number, length: number): string {
    const chars = "静かなマークダウンの編集を続けるための長い段落、文字が並ぶ。abcdefghij";
    let s = seed;
    let out = "";
    while (out.length < length) {
      s = (s * 1103515245 + 12345) >>> 0;
      out += chars[s % chars.length];
    }
    return out;
  }
  function timed(mine: string, theirs: string) {
    const start = performance.now();
    const diff = computeConflictDiff(mine, theirs);
    return { diff, ms: performance.now() - start };
  }

  it("5 KB の段落が 100 か所まるごと違っても 1 秒以内に出し、組み立ては正しい", () => {
    const mine: string[] = [];
    const theirs: string[] = [];
    for (let i = 0; i < 100; i += 1) {
      mine.push(`## 節 ${i}`, paragraph(i, 5000), "");
      theirs.push(`## 節 ${i}`, paragraph(i + 1000, 5000), "");
    }
    const { diff, ms } = timed(mine.join("\n"), theirs.join("\n"));
    expect(ms).toBeLessThan(1000);
    expect(diff.hunks).toHaveLength(100);
    expect(assembleResult(diff, selectAll(diff, "theirs"))).toBe(theirs.join("\n"));
  });

  it("75 KB の行のかたまりが続いても 1 秒以内に出し、文字単位は出さない", () => {
    const mine: string[] = [];
    const theirs: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      mine.push(`見出し ${i}`, paragraph(i, 75_000));
      theirs.push(`見出し ${i}`, paragraph(i + 500, 75_000));
    }
    const { diff, ms } = timed(mine.join("\n"), theirs.join("\n"));
    expect(ms).toBeLessThan(1000);
    expect(diff.precise).toBe(false);
    expect(diff.hunks.every((h) => h.mineMarks === null && h.theirsMarks === null)).toBe(true);
    expect(assembleResult(diff, selectAll(diff, "theirs"))).toBe(theirs.join("\n"));
  });

  it("片側が空のかたまりは、書記素に分けずに全体を違いとして示す", () => {
    const long = paragraph(1, 200_000);
    const { diff, ms } = timed("前\n後", `前\n${long}\n後`);
    expect(ms).toBeLessThan(200);
    expect(diff.hunks[0]!.mineMarks).toEqual([]);
    expect(diff.hunks[0]!.theirsMarks).toEqual([{ from: 0, to: long.length }]);
    expect(diff.precise).toBe(true);
  });
});
