/**
 * Tauri の外で動かすためのフォールバック。
 *
 * 用途は 2 つだけ。
 * - ブラウザで UI を目視確認する
 * - テストで Document service を動かす
 *
 * 本番では使われない（`isNative()` が true になる）。
 * 実ファイルには触らないので、ここでの save は memory 上だけで完結する。
 */

import { NativeError } from "@/domain/document/errors";
import type {
  DiskRevision,
  DocumentSummary,
  RecoverySnapshot,
  SearchFileResult,
  SearchMatch,
  SearchQuery,
  WorkspaceMetadata,
} from "@/domain/document/types";

const SAMPLE = `---
title: Designing quieter software
tags:
  - design
  - editor
status: draft
created: 2026-09-04
---

# Designing quieter software

A good writing tool should disappear before the first sentence is finished.

## The interface is not the work

Most editors keep reminding us that they are editors: toolbars, borders, mode
labels, formatting controls. Each element can be justified on its own, yet
together they compete with the page.

- Commands exist, but stay behind \`Ctrl+K\`.
- Preview exists, but never owns the screen by default.
- Files exist, but the sidebar can disappear completely.

> The interface should feel less like software and more like a clean surface
> with memory.

## One warm system

| Element | Default | Reason |
| --- | --- | --- |
| File tree | Visible | Keeps document context nearby |
| Preview | Hidden | Writing remains the primary mode |
| Save state | Inline | A small dot appears only while unsaved |
`;

interface FakeFile {
  content: string;
  modifiedAt: number;
  createdAt: number;
}

/** 作成日時を数日ずつずらし、Sidebar の並び順（ADR-019）を目視できるようにする。 */
function seed(content: string, daysAgo: number): FakeFile {
  return { content, modifiedAt: Date.now(), createdAt: Date.now() - daysAgo * 86_400_000 };
}

const files = new Map<string, FakeFile>([
  ["/notes/designing-quieter-software.md", seed(SAMPLE, 3)],
  ["/notes/editor-principles.md", seed("# Editor principles\n\nQuiet by default.\n", 12)],
  ["/notes/scratch.md", seed("scratch\n", 0)],
  ["/notes/docs/design.md", seed("# Design\n\nNested folder sample.\n", 5)],
  ["/notes/2026-archive-sample.md", seed("# Old note\n", 40)],
  // Workspace の外。Recent セクション（ADR-013）の確認用。
  ["/downloads/meeting-notes.md", seed("# Meeting notes\n\nOutside the workspace.\n", 1)],
  ["/repo/README.md", seed("# README\n", 90)],
]);

let metadata: WorkspaceMetadata = {
  version: 1,
  archived: ["2026-archive-sample.md"],
  pinned: [],
  lastOpened: "designing-quieter-software.md",
  expandedFolders: ["docs"],
};

/**
 * ブラウザ確認用の初期 App settings。
 *
 * Recent（ADR-013）と Workspace 履歴（ADR-016）は、実際に開かないと出ない。
 * 目視確認できるよう最初から数件入れておく。テストは resetFallback で null へ戻す。
 */
let appSettings: unknown = {
  // 10 件 + `More` の見え方まで確認できるよう、畳んだ表示件数より多く入れておく。
  recentFiles: [
    "/downloads/meeting-notes.md",
    "/repo/README.md",
    "/downloads/spec.md",
    "/repo/CHANGELOG.md",
    "/desktop/idea.md",
    "/downloads/agenda.md",
    "/repo/docs/api.md",
    "/desktop/todo.md",
    "/downloads/report.md",
    "/repo/docs/setup.md",
    "/desktop/scratch.md",
    "/downloads/old-notes.md",
    "/repo/LICENSE.md",
  ].map((path, index, all) => ({
    path,
    filename: path.slice(path.lastIndexOf("/") + 1),
    openedAt: all.length - index,
  })),
  workspaces: [
    { path: "/work-notes", name: "work-notes", openedAt: Date.now() - 2 * 3_600_000 },
    { path: "/repo/docs", name: "docs", openedAt: Date.now() - 26 * 3_600_000 },
    { path: "/personal", name: "personal", openedAt: Date.now() - 4 * 86_400_000 },
    { path: "/research", name: "research", openedAt: Date.now() - 12 * 86_400_000 },
    { path: "/blog/content", name: "content", openedAt: Date.now() - 40 * 86_400_000 },
  ],
};

function hash(text: string): string {
  // 衝突検知の用途としては十分な簡易ハッシュ。本番は blake3（Rust 側）。
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

function revisionOf(file: FakeFile): DiskRevision {
  return {
    modifiedAt: file.modifiedAt,
    size: file.content.length,
    contentHash: hash(file.content),
  };
}

function summaryOf(path: string): DocumentSummary {
  const file = files.get(path)!;
  const filename = path.slice(path.lastIndexOf("/") + 1);
  const dot = filename.lastIndexOf(".");
  return {
    relativePath: path.replace("/notes/", ""),
    path,
    filename,
    title: dot > 0 ? filename.slice(0, dot) : filename,
    modifiedAt: file.modifiedAt,
    createdAt: file.createdAt,
    size: file.content.length,
  };
}

function snapshot() {
  return {
    rootPath: "/notes",
    name: "notes",
    documents: [...files.keys()]
      .filter((path) => path.startsWith("/notes/"))
      .sort()
      .map(summaryOf),
    truncated: false,
  };
}

/** Crash recovery の snapshot（U-014）。Rust 側の App Data の代わり。 */
const recovery = new Map<string, RecoverySnapshot>();
/** 破棄を選んで退避した snapshot（ADR-034）。 */
const discardedRecovery: RecoverySnapshot[] = [];

/** テスト用。前回クラッシュしたときに残った snapshot を模す。 */
export function seedRecovery(path: string, content: string): void {
  recovery.set(path, { path, content, savedAt: Date.now() });
}

/** テスト用。いま残っている snapshot と、破棄して退避したもの。 */
export function recoveryState(): { live: RecoverySnapshot[]; discarded: RecoverySnapshot[] } {
  return { live: [...recovery.values()], discarded: [...discardedRecovery] };
}

/** テスト用。IO が飛んでいる最中の状態を作るための遅延。 */
let artificialDelay = 0;

export function setFallbackDelay(ms: number): void {
  artificialDelay = ms;
}

export async function browserFallback<T>(
  cmd: string,
  args?: Record<string, unknown>,
): Promise<T> {
  const arg = (key: string) => (args ?? {})[key];

  if (artificialDelay > 0) {
    await new Promise((resolve) => setTimeout(resolve, artificialDelay));
  }

  switch (cmd) {
    case "open_workspace":
      return { ...snapshot(), metadata } as T;

    case "list_documents":
      return snapshot() as T;

    case "load_workspace_metadata":
      return metadata as T;

    case "save_workspace_metadata":
      metadata = arg("metadata") as typeof metadata;
      return undefined as T;

    case "set_archived": {
      const relativePaths = arg("relativePaths") as string[];
      const archived = arg("archived") as boolean;
      const rest = metadata.archived.filter((p) => !relativePaths.includes(p));
      metadata = { ...metadata, archived: archived ? [...rest, ...relativePaths] : rest };
      return metadata as T;
    }

    case "set_pinned": {
      const relativePaths = arg("relativePaths") as string[];
      const pinned = arg("pinned") as boolean;
      const rest = metadata.pinned.filter((p) => !relativePaths.includes(p));
      metadata = { ...metadata, pinned: pinned ? [...rest, ...relativePaths] : rest };
      return metadata as T;
    }

    /*
     * Rust 側（filesystem/search.rs）の縮小版。
     * ブラウザで UI を確認するためだけのもので、上限も preview の切り出しも持たない。
     * 挙動の正は Rust 側であり、ここを仕様の根拠にしない。
     */
    case "search_workspace": {
      const query = arg("query") as SearchQuery;
      const needle = query.query.trim();
      if (!needle) {
        return { files: [], totalMatches: 0, truncated: false, scannedFiles: 0 } as T;
      }
      const compare = (s: string) => (query.caseSensitive ? s : s.toLowerCase());
      const target = compare(needle);
      const results: SearchFileResult[] = [];
      let totalMatches = 0;
      let scannedFiles = 0;

      for (const path of [...files.keys()].sort()) {
        const summary = summaryOf(path);
        const isArchived = metadata.archived.includes(summary.relativePath);
        if (isArchived && !query.includeArchived) continue;
        scannedFiles += 1;

        const matches: SearchMatch[] = [];
        files.get(path)!.content.split("\n").forEach((line, index) => {
          const haystack = compare(line);
          let at = haystack.indexOf(target);
          while (at !== -1) {
            matches.push({
              line: index + 1,
              column: at + 1,
              length: needle.length,
              preview: line.trim(),
              previewColumn: at - (line.length - line.trimStart().length),
              previewTruncatedStart: false,
              previewTruncatedEnd: false,
            });
            at = haystack.indexOf(target, at + needle.length);
          }
        });

        if (matches.length === 0) continue;
        totalMatches += matches.length;
        results.push({
          document: summary,
          matches,
          matchCount: matches.length,
          archived: isArchived,
        });
      }

      results.sort((a, b) => b.matchCount - a.matchCount);
      return { files: results, totalMatches, truncated: false, scannedFiles } as T;
    }

    case "read_document": {
      const path = arg("path") as string;
      const file = files.get(path);
      if (!file) throw new NativeError("NOT_FOUND", { path });
      const filename = path.slice(path.lastIndexOf("/") + 1);
      return {
        path,
        filename,
        content: file.content,
        encoding: "utf-8",
        hasBom: false,
        lineEnding: "lf",
        revision: revisionOf(file),
      } as T;
    }

    case "save_document": {
      const input = arg("input") as {
        path: string;
        content: string;
        expectedRevision: DiskRevision | null;
      };
      const file = files.get(input.path);
      if (!file && input.expectedRevision) throw new NativeError("NOT_FOUND");
      if (file && input.expectedRevision) {
        if (revisionOf(file).contentHash !== input.expectedRevision.contentHash) {
          throw new NativeError("CONFLICT", { path: input.path });
        }
      }
      const next: FakeFile = {
        content: input.content,
        modifiedAt: Date.now(),
        createdAt: file?.createdAt ?? Date.now(),
      };
      files.set(input.path, next);
      return revisionOf(next) as T;
    }

    case "create_document": {
      const input = (arg("input") ?? {}) as { filename?: string };
      const requested = input.filename ?? "Untitled.md";
      const dot = requested.lastIndexOf(".");
      const stem = dot > 0 ? requested.slice(0, dot) : requested;
      const ext = dot > 0 ? requested.slice(dot) : ".md";
      let candidate = `/notes/${stem}${ext}`;
      let n = 2;
      while (files.has(candidate)) {
        candidate = `/notes/${stem} ${n}${ext}`;
        n += 1;
      }
      files.set(candidate, { content: "", modifiedAt: Date.now(), createdAt: Date.now() });
      return summaryOf(candidate) as T;
    }

    case "rename_document": {
      const from = arg("from") as string;
      const toFilename = arg("toFilename") as string;
      const file = files.get(from);
      if (!file) throw new NativeError("NOT_FOUND", { path: from });
      const to = `${from.slice(0, from.lastIndexOf("/"))}/${toFilename}`;
      if (to !== from && files.has(to)) {
        throw new NativeError("ALREADY_EXISTS", { path: to });
      }
      files.delete(from);
      files.set(to, file);
      const dot = toFilename.lastIndexOf(".");
      return {
        path: to,
        relativePath: to.replace("/notes/", ""),
        filename: toFilename,
        title: dot > 0 ? toFilename.slice(0, dot) : toFilename,
      } as T;
    }

    case "duplicate_document": {
      const path = arg("path") as string;
      const file = files.get(path);
      if (!file) throw new NativeError("NOT_FOUND", { path });
      const copy = path.replace(/(\.[^.]+)$/, " copy$1");
      files.set(copy, { ...file });
      return copy as T;
    }

    case "document_revision": {
      const path = arg("path") as string;
      const file = files.get(path);
      if (!file) throw new NativeError("NOT_FOUND", { path });
      return revisionOf(file) as T;
    }

    // ブラウザには書けないので、Markdown に入る相対パスだけ返す。
    case "save_pasted_image": {
      const filename = arg("filename") as string;
      return { path: `/assets/${filename}`, relativePath: `assets/${filename}` } as T;
    }

    case "load_app_settings":
      return appSettings as T;

    case "save_app_settings":
      appSettings = arg("settingsJson");
      return undefined as T;

    case "write_recovery_snapshot": {
      const path = arg("path") as string;
      recovery.set(path, { path, content: arg("content") as string, savedAt: Date.now() });
      return undefined as T;
    }

    case "clear_recovery_snapshot":
      recovery.delete(arg("path") as string);
      return undefined as T;

    case "read_recovery_snapshot":
      return (recovery.get(arg("path") as string) ?? null) as T;

    case "discard_recovery_snapshot": {
      const path = arg("path") as string;
      const snapshot = recovery.get(path);
      if (snapshot) discardedRecovery.push(snapshot);
      recovery.delete(path);
      return undefined as T;
    }

    case "list_recovery_snapshots":
      return [...recovery.values()] as T;

    case "allow_single_file":
      return arg("path") as T;

    case "take_launch_target":
      return null as T;

    // Explorer の右クリック登録（ADR-014）は Windows の実アプリだけの機能。
    case "context_menu_status":
      return { supported: false, enabled: false } as T;

    case "reveal_in_file_manager":
    case "reveal_path":
    case "open_pdf":
    case "open_in_new_window":
    case "open_workspace_in_new_window":
    case "register_document_window":
      return undefined as T;

    case "export_pdf":
      throw new NativeError("IO_ERROR", { message: "ブラウザでは PDF を書き出せません" });

    case "open_external": {
      const url = arg("url") as string;
      window.open(url, "_blank", "noopener,noreferrer");
      return undefined as T;
    }

    default:
      throw new NativeError("IO_ERROR", { message: `unsupported command: ${cmd}` });
  }
}

/** テスト用。フォールバックの状態を初期化する。 */
export function resetFallback(): void {
  files.clear();
  files.set("/notes/a.md", { content: "# A\n", modifiedAt: 1000, createdAt: 1000 });
  files.set("/notes/b.md", { content: "# B\n", modifiedAt: 1000, createdAt: 1000 });
  metadata = { version: 1, archived: [], pinned: [], lastOpened: null, expandedFolders: [] };
  appSettings = null;
  recovery.clear();
  discardedRecovery.length = 0;
}

/** テスト用。外部プロセスによる書き換えを模す。 */
export function externalWrite(path: string, content: string): void {
  files.set(path, {
    content,
    modifiedAt: Date.now() + 1,
    createdAt: files.get(path)?.createdAt ?? Date.now(),
  });
}

/** フォールバックの file watcher。ブラウザでは外部変更が起きないので、下の模擬からだけ届く。 */
type FallbackWatchEvent = { type: "changed"; path: string; revision: DiskRevision };
const watchers = new Set<(event: FallbackWatchEvent) => void>();

export function onFallbackFileChange(handler: (event: FallbackWatchEvent) => void): () => void {
  watchers.add(handler);
  return () => watchers.delete(handler);
}

/**
 * テスト用。外部プロセスが書き換え、watcher が気付いたところまでを模す。
 * ブラウザ版の E2E から外部変更の読み直しを確かめるため、開発サーバーでは
 * `window.__quietFallback` からも呼べる（本番の Tauri では読み込まれない）。
 */
export function simulateExternalChange(path: string, content: string): void {
  externalWrite(path, content);
  const file = files.get(path)!;
  for (const watcher of watchers) watcher({ type: "changed", path, revision: revisionOf(file) });
}

if (import.meta.env.DEV && typeof window !== "undefined") {
  (window as unknown as { __quietFallback?: unknown }).__quietFallback = {
    externalChange: simulateExternalChange,
    seedRecovery,
    recoveryState,
  };
}
