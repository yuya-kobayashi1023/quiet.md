/**
 * 長文 Markdown 編集のベンチマーク・回帰ガード用の決定論的文書ジェネレータ。
 *
 * 乱数や現在時刻を使わず、同じ引数なら常に同じ Markdown を返す。
 * 既定（125 セクション）で約 10,000 行・テーブル 125 個・コードブロック 250 個・
 * 日本語段落・タスクリスト・YAML Front Matter を含む文書を生成する。
 */

export interface LargeMarkdownOptions {
  /** セクション数（1 セクション ≒ 62 行）。既定 160（約 10,000 行）。 */
  sections?: number;
  /** YAML Front Matter を先頭に含めるか。既定 true。 */
  frontmatter?: boolean;
}

const LANGUAGES = ["typescript", "rust", "json", "sql"] as const;

function codeSample(section: number, kind: (typeof LANGUAGES)[number]): string {
  switch (kind) {
    case "typescript":
      return [
        "```typescript",
        `export interface SectionMetrics${section} {`,
        "  readonly id: number;",
        "  readonly lines: number;",
        "  readonly parseCount: number;",
        "  readonly label: string;",
        "}",
        "",
        `export function summarizeSection${section}(items: SectionMetrics${section}[]): number {`,
        "  let total = 0;",
        "  for (const item of items) {",
        "    if (item.lines > 0 && item.parseCount >= 0) {",
        "      total += item.lines * (item.parseCount + 1);",
        "    }",
        "  }",
        "  return total;",
        "}",
        "```",
      ].join("\n");
    case "rust":
      return [
        "```rust",
        `pub struct ChunkRecord${section} {`,
        "    pub offset: usize,",
        "    pub length: usize,",
        "    pub dirty: bool,",
        "}",
        "",
        `pub fn count_dirty_${section}(records: &[ChunkRecord${section}]) -> usize {`,
        "    records",
        "        .iter()",
        "        .filter(|entry| entry.dirty && entry.length > 0)",
        "        .map(|entry| entry.length)",
        "        .sum()",
        "}",
        "```",
      ].join("\n");
    case "json":
      return [
        "```json",
        "{",
        `  "section": ${section},`,
        `  "name": "benchmark-section-${section}",`,
        '  "mode": "split",',
        '  "metrics": {',
        `    "tables": ${section},`,
        `    "codeBlocks": ${section * 2},`,
        '    "deterministic": true',
        "  },",
        '  "tags": ["quiet", "markdown", "performance"]',
        "}",
        "```",
      ].join("\n");
    case "sql":
      return [
        "```sql",
        `-- セクション ${section} の集計クエリ`,
        "SELECT",
        "  doc_id,",
        "  section_index,",
        "  COUNT(*) AS edit_events,",
        "  MAX(line_count) AS peak_lines",
        "FROM editor_telemetry_fixture",
        `WHERE section_index = ${section}`,
        "  AND mode IN ('write', 'split', 'live')",
        "GROUP BY doc_id, section_index",
        "ORDER BY peak_lines DESC;",
        "```",
      ].join("\n");
  }
}

function tableSample(section: number): string {
  const rows = [
    "| 項目 | モード | 行数 | 状態 | メモ |",
    "| :--- | :--- | ---: | :--- | :--- |",
  ];
  for (let r = 1; r <= 10; r++) {
    const mode = r % 3 === 0 ? "Split" : r % 3 === 1 ? "Live" : "Source";
    const lines = section * 80 + r;
    const status = r % 2 === 0 ? "確認済" : "計測中";
    rows.push(
      `| 項目 ${section}-${r} | ${mode} | ${lines} | ${status} | テーブルセル **${r}** の説明と \`code_${r}\` |`,
    );
  }
  return rows.join("\n");
}

export function generateLargeMarkdown(options: LargeMarkdownOptions = {}): string {
  const sections = options.sections ?? 160;
  const frontmatter = options.frontmatter ?? true;
  const parts: string[] = [];

  if (frontmatter) {
    parts.push(
      [
        "---",
        "title: 長文 Markdown ベンチマーク文書",
        "tags:",
        "  - benchmark",
        "  - performance",
        "  - markdown",
        "status: draft",
        "created: 2026-12-16",
        "---",
      ].join("\n"),
    );
  }

  parts.push("# 長文 Markdown 編集ベンチマーク");
  parts.push(
    "この文書は、数千〜1万行規模の Markdown を編集するときの入力応答性・プレビュー更新・ライブ装飾・自動保存のコストを決定論的に検証するための素材です。",
  );

  for (let i = 1; i <= sections; i++) {
    const langA = LANGUAGES[(i - 1) % LANGUAGES.length]!;
    const langB = LANGUAGES[i % LANGUAGES.length]!;
    parts.push(
      [
        `## セクション ${i}: 長文編集と描画の設計`,
        "",
        `第 ${i} 章では **日本語の連続入力** と *IME 変換中* の振る舞いを確認します。本文中には \`inline_token_${i}\` や ~~古い表現~~、[関連ノート](./section-${i}.md) が混在します。`,
        `複数行にわたる段落では、CJK の改行処理や行番号マッピングの整合性も保たれる必要があります。`,
        `静かなエディタは長い原稿でも引っかかりなく書き続けられることが大切です。`,
        "",
        `- [x] セクション ${i} の前提条件を確認する`,
        `- [ ] IME 変換中に重い再計算を走らせない（項目 ${i}）`,
        `  - 子項目の箇条書き: 字下げレイアウトの計算コストを確認する`,
        `  - もう一つの子項目: 番号付きやネスト時の追従を確かめる`,
        `- 通常の箇条書き項目 ${i}-A`,
        `- 通常の箇条書き項目 ${i}-B`,
        "",
        tableSample(i),
        "",
        codeSample(i, langA),
        "",
        codeSample(i, langB),
        "",
        `> 引用 ${i}: 編集の応答性を損なわない範囲で、プレビューとライブ装飾を自然に追従させる。`,
        "> 長い文書では計算量を文書全体ではなく必要な範囲とタイミングに抑える。",
        "",
        "---",
      ].join("\n"),
    );
  }

  return parts.join("\n\n") + "\n";
}

/**
 * キャッシュ容量境界（既定 513 見出し > グローバル LRU 512）の決定論的ベンチマーク文書。
 *
 * 1 セクション編集時に LRU スラッシング（全件再解析）が起きないことを検証する。
 */
export function generateManyHeadingsMarkdown(headings = 513): string {
  const sections = Array.from(
    { length: headings },
    (_, i) => `## 見出し ${i + 1}\n\n本文段落 ${i + 1} の内容です。`,
  );
  return sections.join("\n\n") + "\n";
}
