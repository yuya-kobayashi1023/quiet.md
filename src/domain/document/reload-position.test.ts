import { describe, expect, it } from "vitest";
import { mapPositionAcrossReload, mapRangesAcrossReload } from "./reload-position";

describe("mapPositionAcrossReload（ADR-033）", () => {
  it("本文が同じなら位置を変えない", () => {
    const text = "# Title\n\nbody\n";
    for (let pos = 0; pos <= text.length; pos++) {
      expect(mapPositionAcrossReload(text, text, pos)).toBe(pos);
    }
  });

  it("変わった箇所より前の位置はそのまま", () => {
    const before = "first\nsecond\nthird\n";
    const after = "first\nsecond\nTHIRD changed\n";
    expect(mapPositionAcrossReload(before, after, 3)).toBe(3);
    expect(mapPositionAcrossReload(before, after, 9)).toBe(9);
  });

  it("前に行が足されたら、後ろの位置は同じ文字の上へずれる", () => {
    const before = "alpha\nbeta\n";
    const after = "inserted line\nalpha\nbeta\n";
    const pos = before.indexOf("beta") + 2;
    expect(after.slice(mapPositionAcrossReload(before, after, pos))).toBe("ta\n");
  });

  it("前の行が消えたら、後ろの位置は詰める", () => {
    const before = "drop me\nkeep\n";
    const after = "keep\n";
    expect(mapPositionAcrossReload(before, after, before.indexOf("eep"))).toBe(1);
  });

  it("変わった範囲の中にあった位置は、その範囲の終わりへ丸める", () => {
    const before = "head long middle part tail";
    const after = "head X tail";
    const inside = before.indexOf("middle") + 3;
    expect(mapPositionAcrossReload(before, after, inside)).toBe(after.indexOf(" tail"));
  });

  it("末尾が削られたら文末へ丸める", () => {
    const before = "line 1\nline 2\nline 3\n";
    const after = "line 1\n";
    expect(mapPositionAcrossReload(before, after, before.length)).toBe(after.length);
    expect(mapPositionAcrossReload(before, after, 12)).toBe(after.length);
  });

  it("空になっても 0 に収まる", () => {
    expect(mapPositionAcrossReload("something", "", 5)).toBe(0);
  });

  it("範囲外の位置も文書の中へ収める", () => {
    expect(mapPositionAcrossReload("abc", "abc", 99)).toBe(3);
    expect(mapPositionAcrossReload("abc", "abc", -1)).toBe(0);
  });

  it("全体が書き換わったら、先頭からの距離を保って文書の中へ収める", () => {
    expect(mapPositionAcrossReload("abcdef", "XYZ", 2)).toBe(2);
    expect(mapPositionAcrossReload("abcdef", "XYZ", 5)).toBe(3);
  });

  it("サロゲートペアの途中に置かない", () => {
    // U+1F600 と U+10600 は下位サロゲートが同じで、上位だけが違う。
    const before = "aXY\u{1F600}b";
    const after = "a\u{10600}b";
    const mapped = mapPositionAcrossReload(before, after, before.indexOf("Y"));
    expect(mapped === 1 || mapped === 3).toBe(true);

    // 😀 と 😃 は上位サロゲートが同じで、下位だけが違う。
    const emoji = mapPositionAcrossReload("a😀XYb", "a😃b", 4);
    expect(emoji === 1 || emoji === 3).toBe(true);
  });
});

describe("mapRangesAcrossReload", () => {
  it("選択の向きと範囲を保つ", () => {
    const before = "intro\nselected words\n";
    const after = "new intro line\nintro\nselected words\n";
    const from = before.indexOf("selected");
    const to = from + "selected".length;
    const range = mapRangesAcrossReload(before, after, [{ anchor: to, head: from }])[0]!;
    expect(range.anchor).toBeGreaterThan(range.head);
    expect(after.slice(range.head, range.anchor)).toBe("selected");
  });

  it("複数の範囲を同じ差分で写す", () => {
    const before = "aa bb cc";
    const after = "aa bb cc dd";
    expect(
      mapRangesAcrossReload(before, after, [
        { anchor: 0, head: 2 },
        { anchor: 6, head: 8 },
      ]),
    ).toEqual([
      { anchor: 0, head: 2 },
      { anchor: 6, head: 8 },
    ]);
  });
});
