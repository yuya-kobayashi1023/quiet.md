export interface Match {
  from: number;
  to: number;
}

/** 「İ」→「i + 結合文字」等で後続の UTF-16 位置がずれる場合は、その字を保つ。 */
function foldCase(text: string): string {
  const lower = text.toLowerCase();
  if (lower.length === text.length) return lower;
  return text.replace(/\p{Uppercase}/gu, (char) => {
    const folded = char.toLowerCase();
    return folded.length === char.length ? folded : char;
  });
}

/** 本文の選択をそのまま検索語にできるよう、長さにかかわらず文字列として探す。 */
export function findMatches(text: string, query: string, caseSensitive: boolean): Match[] {
  if (!query) return [];
  const haystack = caseSensitive ? text : foldCase(text);
  const needle = caseSensitive ? query : foldCase(query);
  const matches: Match[] = [];
  let from = haystack.indexOf(needle);
  while (from !== -1 && matches.length < 5000) {
    matches.push({ from, to: from + needle.length });
    from = haystack.indexOf(needle, from + needle.length);
  }
  return matches;
}
