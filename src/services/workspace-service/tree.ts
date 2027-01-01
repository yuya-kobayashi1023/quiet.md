import type { DocumentSummary } from "@/domain/document/types";

/** サイドバーが描くツリーの 1 行。 */
export type TreeRow =
  | { kind: "folder"; path: string; name: string; depth: number; expanded: boolean }
  | { kind: "file"; depth: number; document: DocumentSummary; pinned: boolean };

interface FolderNode {
  folders: Map<string, FolderNode>;
  files: DocumentSummary[];
}

const emptyFolder = (): FolderNode => ({ folders: new Map(), files: [] });

/** Native と同じ比較（`to_lowercase().cmp()`）。locale に依らない。 */
function compareName(a: string, b: string): number {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x < y ? -1 : x > y ? 1 : 0;
}

/**
 * ファイル一覧から、サイドバーが描く行の並びを作る。
 *
 * - Notes と Archive を分ける（U-005）
 * - ピン止めしたファイルは、サブフォルダにあっても区分の先頭に depth 0 で置く（ADR-020）。
 *   フォルダ側には出さないが、所属フォルダの行は残す。ピン同士は作成日時の新しい順
 * - 残りは各階層でフォルダ行を名前順に置き、その後にファイル行を作成日時の新しい順に置く（ADR-019）。
 *   作成日時が同じファイルは Native の並び（名前順）を保つ
 * - フォルダは折りたたみ可能。閉じているフォルダの中身は行にしない（U-024）
 */
export function buildTree(
  documents: DocumentSummary[],
  archived: string[],
  expandedFolders: string[],
  section: "notes" | "archive",
  pinned: string[],
): TreeRow[] {
  const archivedSet = new Set(archived);
  const pinnedSet = new Set(pinned);
  const expanded = new Set(expandedFolders);

  const rows: TreeRow[] = [];
  const root = emptyFolder();
  const pinnedDocs: DocumentSummary[] = [];
  for (const doc of documents) {
    if (archivedSet.has(doc.relativePath) !== (section === "archive")) continue;
    const segments = doc.relativePath.split("/");
    let node = root;
    for (const name of segments.slice(0, -1)) {
      let child = node.folders.get(name);
      if (!child) {
        child = emptyFolder();
        node.folders.set(name, child);
      }
      node = child;
    }
    // ピン止めは先頭の群へ移すが、所属フォルダの行は残す（中身が全部ピンでも消さない）
    if (pinnedSet.has(doc.relativePath)) pinnedDocs.push(doc);
    else node.files.push(doc);
  }

  for (const document of pinnedDocs.sort((a, b) => b.createdAt - a.createdAt)) {
    rows.push({ kind: "file", depth: 0, document, pinned: true });
  }

  const emit = (node: FolderNode, prefix: string, depth: number) => {
    const folders = [...node.folders].sort(([a], [b]) => compareName(a, b));
    for (const [name, child] of folders) {
      const path = prefix ? `${prefix}/${name}` : name;
      const isExpanded = expanded.has(path);
      rows.push({ kind: "folder", path, name, depth, expanded: isExpanded });
      if (isExpanded) emit(child, path, depth + 1);
    }
    const files = [...node.files].sort((a, b) => b.createdAt - a.createdAt);
    for (const document of files) {
      rows.push({ kind: "file", depth, document, pinned: false });
    }
  };
  emit(root, "", 0);

  return rows;
}
