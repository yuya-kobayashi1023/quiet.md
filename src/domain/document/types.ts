/**
 * Document / Workspace のモデル。
 * .specs/domain/document-model.md と architecture/interfaces.md に対応する。
 */

export type LineEnding = "lf" | "crlf";

export type SaveState =
  | "clean"
  | "dirty"
  | "saving"
  | "save_error"
  | "conflict"
  | "missing"
  /**
   * 前回クラッシュしたときの未保存の本文（recovery snapshot）を開いた。
   * 本文は Editor に入っているが、ユーザーが選ぶまでディスクへ書かない（ADR-035）。
   */
  | "recovered";

export interface DiskRevision {
  modifiedAt: number;
  size: number;
  /** U-028: mtime と size だけでは足りないため必須。 */
  contentHash: string;
}

export interface DocumentContent {
  path: string;
  filename: string;
  /** メモリ上は常に LF。保存時に lineEnding へ戻す。 */
  content: string;
  encoding: "utf-8";
  hasBom: boolean;
  lineEnding: LineEnding;
  revision: DiskRevision;
}

export interface DocumentSummary {
  relativePath: string;
  path: string;
  filename: string;
  /** 拡張子を除いたファイル名。これが Title（U-006 / U-020）。 */
  title: string;
  modifiedAt: number;
  /** OS のファイル作成時刻（epoch ms）。Sidebar の並び順の根拠（ADR-019）。 */
  createdAt: number;
  size: number;
}

export interface WorkspaceSnapshot {
  rootPath: string;
  name: string;
  documents: DocumentSummary[];
  truncated: boolean;
}

export interface WorkspaceMetadata {
  version: number;
  archived: string[];
  /** ピン止め（ADR-020）。Archive と同じく相対パス。 */
  pinned: string[];
  lastOpened: string | null;
  expandedFolders: string[];
}

/* ------------------------------------------------------------------ *
 * Workspace 全文検索（U-013 / ADR-011）
 * ------------------------------------------------------------------ */

export interface SearchQuery {
  query: string;
  /** 既定は true。Archive も探す。 */
  includeArchived: boolean;
  caseSensitive: boolean;
}

export interface SearchMatch {
  /** ファイル先頭からの行番号（1 始まり）。Front Matter も 1 行として数える。 */
  line: number;
  /** 行頭からの位置（1 始まり、UTF-16 code unit）。JS の文字列位置と一致する。 */
  column: number;
  length: number;
  /** 表示用に切り出した行。 */
  preview: string;
  /** preview 内での一致開始位置。 */
  previewColumn: number;
  previewTruncatedStart: boolean;
  previewTruncatedEnd: boolean;
}

export interface SearchFileResult {
  document: DocumentSummary;
  matches: SearchMatch[];
  /** 総ヒット数。上限で切られている場合 `matches.length` より大きい。 */
  matchCount: number;
  archived: boolean;
}

export interface SearchResults {
  files: SearchFileResult[];
  totalMatches: number;
  /** 上限で打ち切ったか。 */
  truncated: boolean;
  scannedFiles: number;
}

export interface RenameResult {
  path: string;
  relativePath: string;
  filename: string;
  title: string;
}

/** 貼り付けた画像の保存結果（AUTO-050）。 */
export interface SavedImage {
  path: string;
  /** ノートのフォルダから見た `/` 区切りの相対パス。 */
  relativePath: string;
}

/** 版のきっかけ（ADR-037 §1）。`discarded` は保存されなかった変更の退避（ADR-035）。 */
export type HistoryTrigger = "open" | "external" | "save" | "leave" | "restore" | "discarded";

/** 変更履歴の一覧の 1 行。 */
export interface HistoryEntry {
  id: string;
  /** epoch ms */
  at: number;
  trigger: HistoryTrigger;
  /** bytes */
  size: number;
}

export interface HistoryList {
  /** 新しい順。 */
  entries: HistoryEntry[];
  /** 残せなかった版がある。一覧の先頭にだけ出す（ADR-037 §6）。 */
  incomplete: boolean;
}

/** 版の中身。BOM・改行コードが null なら版に記録が無い（戻すときは今の文書の値のまま）。 */
export interface HistoryContent {
  content: string;
  hasBom: boolean | null;
  lineEnding: LineEnding | null;
  /** CRLF と LF が混ざった版。1 つの改行コードでは元のバイト列に戻せないので、全体は戻さない（AUTO-140）。 */
  mixedLineEndings: boolean;
}

export interface RecoverySnapshot {
  path: string;
  content: string;
  savedAt: number;
  /**
   * この本文が元にしたディスクの版（#76）。原本がこの版から変わっていれば、本文は古いか外の変更と
   * ぶつかるので、復元しても保存はこの版を基準に照合する（競合にして原本を上書きしない）。
   * v0.1.9 までの snapshot には無い（undefined / null）。
   */
  base?: DiskRevision | null;
}

/** 開いている 1 文書の状態。 */
export interface DocumentSession {
  path: string;
  filename: string;
  /** ファイル名から拡張子を除いたもの。 */
  title: string;
  /** ディスクへ書く全文（Front Matter を含む）。 */
  text: string;
  hasBom: boolean;
  lineEnding: LineEnding;
  revision: DiskRevision | null;
  saveState: SaveState;
  /** save_error / conflict / missing / recovered のときの詳細。 */
  problem: DocumentProblem | null;
}

export interface DocumentProblem {
  kind: "save_error" | "conflict" | "missing" | "recovered";
  message: string;
  /**
   * conflict で「自分の変更を残す」を選んだが、上書きの前に外部の版を履歴に残せなかった（ADR-038 §3）。
   * 原本は書いていない。banner から控えなしで上書きする操作を外す。too_large は再試行しても残せない。
   */
  notKept?: "failed" | "too_large";
}

/** Title は filename から導出する。保持しない（document-model.md §4）。 */
export function titleOf(filename: string): string {
  const dot = filename.lastIndexOf(".");
  if (dot <= 0) return filename;
  return filename.slice(0, dot);
}

export function filenameWithExtension(title: string, previousFilename: string): string {
  const dot = previousFilename.lastIndexOf(".");
  const ext = dot > 0 ? previousFilename.slice(dot) : ".md";
  return `${title}${ext}`;
}

export interface Heading {
  /** 1–6。本文の見出しレベルそのまま。 */
  level: number;
  text: string;
  id: string;
  /** 本文（Front Matter を除いた文字列）内での開始オフセット。 */
  offset: number;
}

/**
 * sanitize が付ける id の prefix。
 *
 * DOM clobbering 対策として既定のまま残す。TOC から見出しへ飛ぶときは
 * この prefix を付けて参照する。
 */
export const HEADING_ID_PREFIX = "user-content-";
