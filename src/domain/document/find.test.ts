import { expect, it } from "vitest";
import { findMatches } from "./find";

it("長い一行の選択範囲もそのまま検索できる", () => {
  const query = "a".repeat(10000);
  expect(findMatches(query, query, false)).toEqual([{ from: 0, to: query.length }]);
});

it("記号はすべて文字どおりに検索し、元の文字列の範囲を返す", () => {
  const symbols = "[.*+?^${}()|]\\";
  expect(findMatches("😀" + symbols, symbols, false)).toEqual([
    { from: 2, to: 2 + symbols.length },
  ]);
  expect(findMatches("aAa", "a", true)).toHaveLength(2);
  expect(findMatches("aAa", "a", false)).toHaveLength(3);
  expect(findMatches("aAa", "", false)).toEqual([]);
});
