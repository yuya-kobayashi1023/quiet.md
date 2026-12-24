/**
 * GFM の表を全角・半角の表示幅に合わせて桁揃え整形する純粋ロジック（IDEA-019）。
 *
 * - 既存の最小整形 `formatTable`（ADR-031 のテーブル GUI 編集用）は変えず、
 *   明示実行の「表を整形」と将来の IDEA-011（Tab セル移動）で共有できる桁揃え処理を提供する。
 * - 等幅フォントでの縦罫線揃いを優先し、全角文字を 2 桁・半角文字を 1 桁・結合記号等を 0 桁で数える。
 */

import { escapeTableCell, parseTable, type Alignment, type TableData } from "./table";

const MIN_COLUMN_WIDTH = 3;

function isZeroWidth(cp: number): boolean {
  return (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1160 && cp <= 0x11ff) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x200b && cp <= 0x200d) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0x3099 && cp <= 0x309a) ||
    (cp >= 0xd7b0 && cp <= 0xd7ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xfe20 && cp <= 0xfe2f) ||
    cp === 0xfeff ||
    (cp >= 0xe0100 && cp <= 0xe01ef)
  );
}

function isFullWidth(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x231a ||
    cp === 0x231b ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x23e9 && cp <= 0x23f3) ||
    (cp >= 0x23f8 && cp <= 0x23fa) ||
    cp === 0x25fd ||
    cp === 0x25fe ||
    (cp >= 0x2600 && cp <= 0x27bf) ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xa000 && cp <= 0xa4cf) ||
    (cp >= 0xa960 && cp <= 0xa97f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff01 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

/** 等幅フォント上の表示幅（半角 1・全角 2・結合文字など 0）。 */
export function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (isZeroWidth(cp)) continue;
    width += isFullWidth(cp) ? 2 : 1;
  }
  return width;
}

function separatorCell(align: Alignment, width: number): string {
  const w = Math.max(MIN_COLUMN_WIDTH, width);
  if (align === "left") return ":" + "-".repeat(w - 1);
  if (align === "right") return "-".repeat(w - 1) + ":";
  if (align === "center") return ":" + "-".repeat(w - 2) + ":";
  return "-".repeat(w);
}

function padCell(text: string, align: Alignment, width: number): string {
  const pad = Math.max(0, width - displayWidth(text));
  if (align === "right") return " ".repeat(pad) + text;
  if (align === "center") {
    const left = Math.floor(pad / 2);
    return " ".repeat(left) + text + " ".repeat(pad - left);
  }
  return text + " ".repeat(pad);
}

function joinRow(cells: string[]): string {
  return "| " + cells.join(" | ") + " |";
}

/** パース済みの表を列幅に合わせて桁揃えした GFM 文字列へ整形する。 */
export function formatAlignedTable({ rows, align }: TableData): string {
  if (rows.length === 0 || align.length === 0) return "";
  const escaped = rows.map((row) => align.map((_, col) => escapeTableCell(row[col] ?? "")));
  const widths = align.map((_, col) =>
    escaped.reduce((max, row) => Math.max(max, displayWidth(row[col]!)), MIN_COLUMN_WIDTH),
  );
  const formatted = escaped.map((row) =>
    joinRow(row.map((cell, col) => padCell(cell, align[col] ?? null, widths[col]!))),
  );
  const separator = joinRow(align.map((a, col) => separatorCell(a, widths[col]!)));
  formatted.splice(1, 0, separator);
  return formatted.join("\n");
}

/** GFM の表テキストを桁揃え整形する。表として解釈できない（またはセル数上限超）場合は null。 */
export function formatTableSource(source: string): string | null {
  const data = parseTable(source);
  return data ? formatAlignedTable(data) : null;
}
