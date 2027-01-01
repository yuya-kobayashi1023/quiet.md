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

import { NativeError, type NativeErrorCode } from "@/domain/document/errors";
import type {
  DiskRevision,
  DocumentSummary,
  HistoryContent,
  HistoryTrigger,
  LineEnding,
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
  hasBom?: boolean | undefined;
  lineEnding?: LineEnding | undefined;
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
  // 別 Workspace の切り替え確認用（ADR-016 / ADR-024）。
  ["/work-notes/roadmap.md", seed("# Roadmap\n\nSecond workspace sample.\n", 2)],
  ["/work-notes/scratch.md", seed("work scratch\n", 1)],
  // Workspace の外。Recent セクション（ADR-013）の確認用。
  ["/downloads/meeting-notes.md", seed("# Meeting notes\n\nOutside the workspace.\n", 1)],
  ["/repo/README.md", seed("# README\n", 90)],
]);

let currentRoot = "/notes";

const emptyMetadata = (): WorkspaceMetadata => ({
  version: 1,
  archived: [],
  pinned: [],
  lastOpened: null,
  expandedFolders: [],
});

const metadataByRoot = new Map<string, WorkspaceMetadata>([
  [
    "/notes",
    {
      version: 1,
      archived: ["2026-archive-sample.md"],
      pinned: [],
      lastOpened: "designing-quieter-software.md",
      expandedFolders: ["docs"],
    },
  ],
]);

function metadataFor(root = currentRoot): WorkspaceMetadata {
  let current = metadataByRoot.get(root);
  if (!current) {
    current = emptyMetadata();
    metadataByRoot.set(root, current);
  }
  return current;
}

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

function summaryOf(path: string, root = currentRoot): DocumentSummary {
  const file = files.get(path)!;
  const filename = path.slice(path.lastIndexOf("/") + 1);
  const dot = filename.lastIndexOf(".");
  const prefix = `${root}/`;
  return {
    relativePath: path.startsWith(prefix) ? path.slice(prefix.length) : path,
    path,
    filename,
    title: dot > 0 ? filename.slice(0, dot) : filename,
    modifiedAt: file.modifiedAt,
    createdAt: file.createdAt,
    size: file.content.length,
  };
}

function snapshot(root = currentRoot) {
  const prefix = `${root}/`;
  const name = root.slice(root.lastIndexOf("/") + 1) || root;
  return {
    rootPath: root,
    name,
    documents: [...files.keys()]
      .filter((path) => path.startsWith(prefix))
      .sort()
      .map((path) => summaryOf(path, root)),
    truncated: false,
  };
}

/** Crash recovery の snapshot（U-014）。Rust 側の App Data の代わり。 */
const recovery = new Map<string, RecoverySnapshot>();
/** 破棄を選んで退避した snapshot（ADR-035）。 */
const DISCARDED_RECOVERY_LIMIT = 50;
interface FallbackDiscardedRecord {
  stashId: string;
  relocationGen: number;
  lineageEpoch: number;
  snapshot: RecoverySnapshot;
}
interface FallbackLineageStep {
  from: string;
  to: string;
  atEpoch: number;
}
let discardedSeq = 0;
let lineageEpochSeq = 0;
const discardedRecovery: FallbackDiscardedRecord[] = [];
const discardedLineage: FallbackLineageStep[] = [];

function nextFallbackStashId(): string {
  discardedSeq += 1;
  return `stash-${String(discardedSeq).padStart(6, "0")}`;
}

function logicalKeyOf(record: FallbackDiscardedRecord): string {
  const b = record.snapshot.base;
  const bf = b ? `${b.modifiedAt}:${b.size}:${b.contentHash}` : "";
  return `${record.stashId}\0${bf}\0${record.snapshot.content}`;
}

function effectivePathOf(record: FallbackDiscardedRecord): string {
  let cur = record.snapshot.path;
  for (const step of discardedLineage) {
    if (step.atEpoch > record.lineageEpoch && cur === step.from) {
      cur = step.to;
    }
  }
  return cur;
}

function gcFallbackLineage(): void {
  if (discardedLineage.length === 0) return;
  const settled = discardedRecovery.every((item) => effectivePathOf(item) === item.snapshot.path);
  if (settled) discardedLineage.length = 0;
}

function pushDiscarded(snapshot: RecoverySnapshot): void {
  lineageEpochSeq += 1;
  const newest: FallbackDiscardedRecord = {
    stashId: nextFallbackStashId(),
    relocationGen: 0,
    lineageEpoch: lineageEpochSeq,
    snapshot,
  };
  discardedRecovery.push(newest);
  pruneFallbackDiscarded(newest);
}

function globalWinnersByKey(): Map<string, FallbackDiscardedRecord> {
  const winners = new Map<string, FallbackDiscardedRecord>();
  for (const record of discardedRecovery) {
    const key = logicalKeyOf(record);
    const prev = winners.get(key);
    if (
      !prev ||
      record.relocationGen > prev.relocationGen ||
      (record.relocationGen === prev.relocationGen && record.lineageEpoch >= prev.lineageEpoch)
    ) {
      winners.set(key, record);
    }
  }
  return winners;
}

/** 同一複合論理キーの重複コピーを掃除前に片付け、論理件数で 50 件上限を判定する（Rust の prune_discarded と同じ不変条件）。 */
function pruneFallbackDiscarded(newest: FallbackDiscardedRecord): void {
  if (discardedRelocateMode === "read-fail") return;
  const groups = new Map<string, FallbackDiscardedRecord[]>();
  for (const item of discardedRecovery) {
    const key = logicalKeyOf(item);
    const list = groups.get(key) ?? [];
    list.push(item);
    groups.set(key, list);
  }

  const canonicals: FallbackDiscardedRecord[] = [];
  const toRemove = new Set<FallbackDiscardedRecord>();
  for (const list of groups.values()) {
    list.sort(
      (a, b) =>
        Number(b === newest) - Number(a === newest) ||
        b.relocationGen - a.relocationGen ||
        b.lineageEpoch - a.lineageEpoch,
    );
    canonicals.push(list[0]!);
    for (let i = 1; i < list.length; i += 1) {
      toRemove.add(list[i]!);
    }
  }

  if (canonicals.length > DISCARDED_RECOVERY_LIMIT) {
    canonicals.sort(
      (a, b) =>
        Number(a === newest) - Number(b === newest) ||
        a.snapshot.savedAt - b.snapshot.savedAt ||
        (a.stashId < b.stashId ? -1 : a.stashId > b.stashId ? 1 : 0),
    );
    const excess = canonicals.length - DISCARDED_RECOVERY_LIMIT;
    for (let i = 0; i < excess; i += 1) {
      toRemove.add(canonicals[i]!);
    }
  }

  if (toRemove.size > 0) {
    for (let i = discardedRecovery.length - 1; i >= 0; i -= 1) {
      if (toRemove.has(discardedRecovery[i]!)) discardedRecovery.splice(i, 1);
    }
  }
  gcFallbackLineage();
}

interface FakeVersion extends Partial<HistoryContent> {
  id: string;
  at: number;
  trigger: HistoryTrigger;
  content: string;
}

const history = new Map<string, FakeVersion[]>();
let historyIncomplete = false;
let restoreKeepError = false;

/** 版と、破棄した本文の退避（Rust の list と同じく 1 つの一覧にする）。 */
function historyOf(path: string): FakeVersion[] {
  // 複合論理キー単位のグローバル勝者から、改名系譜適用後の所属先が一致するものだけを返す。
  const matched: FallbackDiscardedRecord[] = [];
  for (const record of globalWinnersByKey().values()) {
    if (effectivePathOf(record) === path) matched.push(record);
  }
  const byStashId = new Map<string, FallbackDiscardedRecord[]>();
  for (const record of matched) {
    const list = byStashId.get(record.stashId) ?? [];
    list.push(record);
    byStashId.set(record.stashId, list);
  }
  const usedIds = new Set<string>();
  const discardedVersions: FakeVersion[] = [];
  for (const [stashId, list] of byStashId) {
    list.sort(
      (a, b) =>
        b.relocationGen - a.relocationGen ||
        b.lineageEpoch - a.lineageEpoch ||
        (a.snapshot.content < b.snapshot.content ? -1 : a.snapshot.content > b.snapshot.content ? 1 : 0),
    );
    list.forEach((record, index) => {
      let id = index === 0 ? `discarded-${stashId}` : `discarded-${stashId}-${hash(record.snapshot.content)}`;
      let n = 1;
      while (usedIds.has(id)) {
        id = `discarded-${stashId}-${hash(record.snapshot.content)}-${n}`;
        n += 1;
      }
      usedIds.add(id);
      discardedVersions.push({
        id,
        at: record.snapshot.savedAt,
        trigger: "discarded",
        content: record.snapshot.content,
      });
    });
  }
  return [...(history.get(path) ?? []), ...discardedVersions];
}

/** テスト用。変更履歴の版を足す。 */
export function seedHistory(path: string, version: Omit<FakeVersion, "id">): void {
  const versions = history.get(path) ?? [];
  history.set(path, [...versions, { ...version, id: `version-${versions.length}` }]);
}

/** テスト用。履歴の失敗（残せなかった版がある・戻す前の記録ができない）を模す。 */
export function setHistoryFailure(failure: { incomplete?: boolean; restore?: boolean }): void {
  historyIncomplete = failure.incomplete ?? false;
  restoreKeepError = failure.restore ?? false;
}

/** テスト用。前回クラッシュしたときに残った snapshot を模す。base を省くと v0.1.9 の形式（版情報なし）。 */
export function seedRecovery(path: string, content: string, base?: DiskRevision): void {
  const savedAt = Date.now();
  recovery.set(path, base ? { path, content, savedAt, base } : { path, content, savedAt });
}

/** テスト用。いま残っている snapshot と、破棄して退避したもの。 */
export function recoveryState(): { live: RecoverySnapshot[]; discarded: RecoverySnapshot[] } {
  return { live: [...recovery.values()], discarded: discardedRecovery.map((d) => d.snapshot) };
}

/** テスト用。同一 stashId で本文だけが異なる分岐退避レコードを直接投入する（#138）。 */
export function seedFallbackDiscardedRecord(record: {
  stashId: string;
  relocationGen: number;
  path: string;
  content: string;
  savedAt?: number;
  base?: DiskRevision | null;
}): void {
  lineageEpochSeq += 1;
  discardedRecovery.push({
    stashId: record.stashId,
    relocationGen: record.relocationGen,
    lineageEpoch: lineageEpochSeq,
    snapshot: {
      path: record.path,
      content: record.content,
      savedAt: record.savedAt ?? Date.now(),
      base: record.base ?? null,
    },
  });
}

/** テスト用。IO が飛んでいる最中の状態を作るための遅延。 */
let artificialDelay = 0;

export function setFallbackDelay(ms: number): void {
  artificialDelay = ms;
}

/** テスト用。保存の書き込み失敗を模す。 */
let saveError: NativeErrorCode | null = null;
/** テスト用。読み込み失敗を模す。 */
let readError: NativeErrorCode | null = null;
/** テスト用。復元スナップショット書き込み失敗を模す。 */
let recoveryWriteError: NativeErrorCode | null = null;
/** テスト用。Rename 時の recovery/discarded 付け替え失敗を模す（#138）。 */
export type FallbackDiscardedRelocateMode = "ok" | "fail" | "delete-fail" | "read-fail";
let discardedRelocateMode: FallbackDiscardedRelocateMode = "ok";

export function setFallbackSaveError(code: NativeErrorCode | null): void {
  saveError = code;
}

export function setFallbackReadError(code: NativeErrorCode | null): void {
  readError = code;
}

export function setFallbackRecoveryWriteError(code: NativeErrorCode | null): void {
  recoveryWriteError = code;
}

export function setFallbackDiscardedRelocateError(fail: boolean): void {
  discardedRelocateMode = fail ? "fail" : "ok";
}

export function setFallbackDiscardedRelocateMode(mode: FallbackDiscardedRelocateMode): void {
  discardedRelocateMode = mode;
}

/** テスト用。競合の解消で履歴に残した外部の版（ADR-038 §3）。本番では Rust の history/ に書く。 */
const keptExternals: { path: string; content: string }[] = [];
/** テスト用。外部の版を履歴に残せない（EXTERNAL_NOT_KEPT / EXTERNAL_TOO_LARGE）を模す。 */
let externalKeepError: NativeErrorCode | null = null;

export function setFallbackExternalKeepError(code: NativeErrorCode | null): void {
  externalKeepError = code;
}

export function fallbackKeptExternals(): { path: string; content: string }[] {
  return keptExternals.map((v) => ({ ...v }));
}

/** テスト用。ブラウザ版で reveal 系コマンドが呼ばれた履歴。 */
export interface FallbackRevealCall {
  command: "reveal_in_file_manager" | "reveal_path";
  path: string;
}

const revealedCalls: FallbackRevealCall[] = [];

const WINDOWS_RESERVED_NAMES = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  "COM1",
  "COM2",
  "COM3",
  "COM4",
  "COM5",
  "COM6",
  "COM7",
  "COM8",
  "COM9",
  "LPT1",
  "LPT2",
  "LPT3",
  "LPT4",
  "LPT5",
  "LPT6",
  "LPT7",
  "LPT8",
  "LPT9",
]);

/** Rust 側（filesystem/paths.rs::validate_filename）と同じファイル名検証。 */
function validateFilename(name: string): void {
  const invalid = (reason: string): never => {
    throw new NativeError("INVALID_FILENAME", { filename: name, reason });
  };
  if (name.length === 0) invalid("empty");
  if (name.length > 255) invalid("too long");
  if (/[\\/:*?"<>|]/.test(name)) invalid('cannot contain / \\ : * ? " < > |');
  for (let i = 0; i < name.length; i++) {
    if (name.charCodeAt(i) < 0x20) invalid("cannot contain control characters");
  }
  if (name === "." || name === "..") invalid("reserved");
  if (name.endsWith(" ") || name.endsWith(".")) invalid("cannot end with a space or a dot");
  const stem = (name.split(".")[0] ?? name).toUpperCase();
  if (WINDOWS_RESERVED_NAMES.has(stem)) invalid("reserved device name on Windows");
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
    case "open_workspace": {
      const requested = arg("path") as string | undefined;
      if (requested) currentRoot = requested;
      return { ...snapshot(currentRoot), metadata: metadataFor(currentRoot) } as T;
    }

    case "list_documents":
      return snapshot(currentRoot) as T;

    case "load_workspace_metadata":
      return metadataFor(currentRoot) as T;

    case "save_workspace_metadata":
      metadataByRoot.set(currentRoot, arg("metadata") as WorkspaceMetadata);
      return undefined as T;

    case "set_archived": {
      const relativePaths = arg("relativePaths") as string[];
      const archived = arg("archived") as boolean;
      const current = metadataFor(currentRoot);
      const rest = current.archived.filter((p) => !relativePaths.includes(p));
      const next = { ...current, archived: archived ? [...rest, ...relativePaths] : rest };
      metadataByRoot.set(currentRoot, next);
      return next as T;
    }

    case "set_pinned": {
      const relativePaths = arg("relativePaths") as string[];
      const pinned = arg("pinned") as boolean;
      const current = metadataFor(currentRoot);
      const rest = current.pinned.filter((p) => !relativePaths.includes(p));
      const next = { ...current, pinned: pinned ? [...rest, ...relativePaths] : rest };
      metadataByRoot.set(currentRoot, next);
      return next as T;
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
      const current = metadataFor(currentRoot);
      const prefix = `${currentRoot}/`;

      for (const path of [...files.keys()].filter((p) => p.startsWith(prefix)).sort()) {
        const summary = summaryOf(path, currentRoot);
        const isArchived = current.archived.includes(summary.relativePath);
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
      if (readError) throw new NativeError(readError, { path });
      const file = files.get(path);
      if (!file) throw new NativeError("NOT_FOUND", { path });
      const filename = path.slice(path.lastIndexOf("/") + 1);
      return {
        path,
        filename,
        content: file.content,
        encoding: "utf-8",
        hasBom: file.hasBom ?? false,
        lineEnding: file.lineEnding ?? "lf",
        revision: revisionOf(file),
      } as T;
    }

    case "save_document": {
      const input = arg("input") as {
        path: string;
        content: string;
        hasBom?: boolean;
        lineEnding?: LineEnding;
        expectedRevision: DiskRevision | null;
        keepExternal?: boolean;
      };
      if (saveError) throw new NativeError(saveError, { path: input.path });
      const file = files.get(input.path);
      if (!file && input.expectedRevision) throw new NativeError("NOT_FOUND");
      if (file && input.expectedRevision) {
        if (revisionOf(file).contentHash !== input.expectedRevision.contentHash) {
          throw new NativeError("CONFLICT", { path: input.path });
        }
      }
      // 競合の解消: 外部の版 B を残せなければ原本を書かない（Rust の save_checked と同じ）。
      if (input.keepExternal) {
        if (!file || !input.expectedRevision) throw new NativeError("CONFLICT", { path: input.path });
        if (externalKeepError) throw new NativeError(externalKeepError, { path: input.path });
        keptExternals.push({ path: input.path, content: file.content });
        seedHistory(input.path, {
          at: Date.now(),
          trigger: "external",
          content: file.content,
          hasBom: file.hasBom ?? false,
          lineEnding: file.lineEnding ?? "lf",
        });
      }
      const next: FakeFile = {
        content: input.content,
        hasBom: input.hasBom,
        lineEnding: input.lineEnding,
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
      let candidate = `${currentRoot}/${stem}${ext}`;
      let n = 2;
      while (files.has(candidate)) {
        candidate = `${currentRoot}/${stem} ${n}${ext}`;
        n += 1;
      }
      files.set(candidate, { content: "", modifiedAt: Date.now(), createdAt: Date.now() });
      return summaryOf(candidate, currentRoot) as T;
    }

    case "rename_document": {
      const from = arg("from") as string;
      const toFilename = arg("toFilename") as string;
      const file = files.get(from);
      if (!file) throw new NativeError("NOT_FOUND", { path: from });
      validateFilename(toFilename);
      const to = `${from.slice(0, from.lastIndexOf("/"))}/${toFilename}`;
      if (to !== from && files.has(to)) {
        throw new NativeError("ALREADY_EXISTS", { path: to });
      }
      files.delete(from);
      files.set(to, file);
      if (to !== from) {
        const oldHistory = history.get(from);
        if (oldHistory) {
          const existing = history.get(to) ?? [];
          history.set(
            to,
            existing.length === 0
              ? oldHistory
              : [...existing, ...oldHistory.map((v, i) => ({ ...v, id: `version-${existing.length + i}` }))],
          );
          history.delete(from);
        }
        if (discardedRelocateMode !== "fail") {
          lineageEpochSeq += 1;
          const stepEpoch = lineageEpochSeq;
          discardedLineage.push({ from, to, atEpoch: stepEpoch });

          if (discardedRelocateMode === "ok" || discardedRelocateMode === "delete-fail") {
            const winners = globalWinnersByKey();
            const toAdd: FallbackDiscardedRecord[] = [];
            const toRemove = new Set<FallbackDiscardedRecord>();

            for (const [key, winner] of winners) {
              if (effectivePathOf(winner) !== to) continue;
              if (winner.snapshot.path === to) {
                for (const item of discardedRecovery) {
                  if (logicalKeyOf(item) === key && item !== winner) {
                    toRemove.add(item);
                  }
                }
              } else {
                for (const item of discardedRecovery) {
                  if (logicalKeyOf(item) === key) {
                    toRemove.add(item);
                  }
                }
                toAdd.push({
                  stashId: winner.stashId,
                  relocationGen: winner.relocationGen + 1,
                  lineageEpoch: stepEpoch,
                  snapshot: { ...winner.snapshot, path: to },
                });
              }
            }

            discardedRecovery.push(...toAdd);
            if (discardedRelocateMode === "ok") {
              for (let i = discardedRecovery.length - 1; i >= 0; i -= 1) {
                if (toRemove.has(discardedRecovery[i]!)) discardedRecovery.splice(i, 1);
              }
              gcFallbackLineage();
            }
          }
        }
        // "fail" は系譜更新を含め失敗した状態を模し、"read-fail" は系譜のみ記録して物理コピーを保留する。
      }
      const dot = toFilename.lastIndexOf(".");
      const prefix = `${currentRoot}/`;
      return {
        path: to,
        relativePath: to.startsWith(prefix) ? to.slice(prefix.length) : to,
        filename: toFilename,
        title: dot > 0 ? toFilename.slice(0, dot) : toFilename,
      } as T;
    }

    case "duplicate_document": {
      const path = arg("path") as string;
      const file = files.get(path);
      if (!file) throw new NativeError("NOT_FOUND", { path });
      const slash = path.lastIndexOf("/");
      const dir = path.slice(0, slash);
      const filename = path.slice(slash + 1);
      const dot = filename.lastIndexOf(".");
      const stem = dot >= 0 ? filename.slice(0, dot) : filename;
      const ext = dot >= 0 ? filename.slice(dot + 1) : "md";
      let candidate = `${dir}/${stem} copy.${ext}`;
      let n = 2;
      while (files.has(candidate)) {
        candidate = `${dir}/${stem} copy ${n}.${ext}`;
        n += 1;
      }
      const now = Date.now();
      files.set(candidate, { content: file.content, modifiedAt: now, createdAt: now });
      return candidate as T;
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
      if (recoveryWriteError) throw new NativeError(recoveryWriteError, { path });
      recovery.set(path, {
        path,
        content: arg("content") as string,
        savedAt: Date.now(),
        base: (arg("base") as DiskRevision | null | undefined) ?? null,
      });
      return undefined as T;
    }

    case "clear_recovery_snapshot":
      recovery.delete(arg("path") as string);
      return undefined as T;

    case "read_recovery_snapshot":
      return (recovery.get(arg("path") as string) ?? null) as T;

    case "backup_external_revision": {
      const path = arg("path") as string;
      if (readError) throw new NativeError(readError, { path });
      const file = files.get(path);
      if (!file) throw new NativeError("NOT_FOUND", { path });
      const base = arg("expected") as DiskRevision;
      if (revisionOf(file).contentHash !== base.contentHash) throw new NativeError("CONFLICT", { path });
      if (recoveryWriteError) throw new NativeError(recoveryWriteError, { path });
      pushDiscarded({ path, content: file.content, savedAt: Date.now(), base });
      return undefined as T;
    }

    case "set_aside_body": {
      const path = arg("path") as string;
      if (recoveryWriteError) throw new NativeError(recoveryWriteError, { path });
      pushDiscarded({
        path,
        content: arg("content") as string,
        savedAt: Date.now(),
        base: arg("base") as DiskRevision | null,
      });
      return undefined as T;
    }

    case "list_history": {
      const path = arg("path") as string;
      const entries = historyOf(path)
        .map(({ id, at, trigger, content }) => ({ id, at, trigger, size: new TextEncoder().encode(content).length }))
        .sort((a, b) => b.at - a.at || (b.id > a.id ? 1 : b.id < a.id ? -1 : 0));
      return { entries, incomplete: historyIncomplete } as T;
    }

    case "read_history_version": {
      const path = arg("path") as string;
      const version = historyOf(path).find((v) => v.id === arg("id"));
      if (!version) throw new NativeError("NOT_FOUND", { path });
      const { content, hasBom = null, lineEnding = null, mixedLineEndings = false } = version;
      return { content, hasBom, lineEnding, mixedLineEndings } as T;
    }

    case "keep_restore_version": {
      const path = arg("path") as string;
      const file = files.get(path);
      if (!file) throw new NativeError("NOT_FOUND", { path });
      if (revisionOf(file).contentHash !== (arg("expected") as DiskRevision).contentHash) {
        throw new NativeError("CONFLICT", { path });
      }
      if (restoreKeepError) throw new NativeError("IO_ERROR", { path });
      seedHistory(path, {
        at: Date.now(),
        trigger: "restore",
        content: file.content,
        hasBom: file.hasBom ?? false,
        lineEnding: file.lineEnding ?? "lf",
      });
      return undefined as T;
    }

    case "discard_recovery_snapshot": {
      const path = arg("path") as string;
      const snapshot = recovery.get(path);
      if (snapshot) pushDiscarded(snapshot);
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
      revealedCalls.push({ command: cmd, path: arg("path") as string });
      return undefined as T;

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
  currentRoot = "/notes";
  metadataByRoot.clear();
  metadataByRoot.set("/notes", emptyMetadata());
  appSettings = null;
  recovery.clear();
  discardedRecovery.length = 0;
  discardedLineage.length = 0;
  discardedSeq = 0;
  lineageEpochSeq = 0;
  history.clear();
  setHistoryFailure({});
  saveError = null;
  readError = null;
  recoveryWriteError = null;
  discardedRelocateMode = "ok";
  externalKeepError = null;
  keptExternals.length = 0;
  revealedCalls.length = 0;
}

/** テスト用。外部プロセスによる書き換えを模す。 */
export function externalWrite(path: string, content: string): void {
  files.set(path, {
    content,
    modifiedAt: Date.now() + 1,
    createdAt: files.get(path)?.createdAt ?? Date.now(),
  });
}

/** テスト用。外部プロセスによる削除を模す。あったら true。 */
export function externalDelete(path: string): boolean {
  return files.delete(path);
}

/** テスト用。外部プロセスによる名前の変更（移動）を模す。 */
export function externalRename(from: string, to: string): void {
  const file = files.get(from);
  if (!file) return;
  files.delete(from);
  files.set(to, file);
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
    seedHistory,
    setHistoryFailure,
    recoveryState,
    setSaveError: setFallbackSaveError,
    setReadError: setFallbackReadError,
    setRecoveryWriteError: setFallbackRecoveryWriteError,
    setExternalKeepError: setFallbackExternalKeepError,
    keptExternals: fallbackKeptExternals,
    revealed: () => [...revealedCalls],
    clearRevealed: () => {
      revealedCalls.length = 0;
    },
  };
}
