# Native / Frontend Interfaces

> 実装時の責任境界を固定するためのたたき台。関数名は変更可。

## 1. Workspace

```ts
openWorkspace(path: string): Promise<WorkspaceSnapshot>
```

```ts
listDocuments(workspaceId: string): Promise<DocumentSummary[]>
```

```ts
createDocument(input: {
  workspaceId: string;
  directory?: string;
  filename?: string;
}): Promise<DocumentSnapshot>
```

---

## 2. Read

```ts
readDocument(path: string): Promise<{
  path: string;
  content: string;
  encoding: "utf-8";
  hasBom: boolean;
  lineEnding: "lf" | "crlf";
  modifiedAt: number;
  size: number;
}>
```

---

## 3. Save

```ts
saveDocument(input: {
  path: string;
  content: string;
  expectedRevision?: {
    modifiedAt: number;
    size: number;
  };
  lineEnding: "lf" | "crlf";
  hasBom: boolean;
}): Promise<{
  modifiedAt: number;
  size: number;
}>
```

Expected revisionが一致しない場合は`CONFLICT`を返す。

[DECIDED: U-028] 版は mtime + size + content hash で表す。保存時の一致の判定は content hash だけで行う（AUTO-080）。

```ts
expectedRevision?: {
  modifiedAt: number;
  size: number;
  contentHash: string;
}
```

hashは最後に読み書きした内容のものをメモリに保持し、
ディスク側は watcher イベント時と、保存の置換直前に読み直して計算する（AUTO-080。保証の範囲は `domain/file-lifecycle.md` §5）。

古い控えの競合で「自分の変更を残す」を選ぶと、保存前に
`backupExternalRevision(path: string, expected: DiskRevision): Promise<void>`（`backup_external_revision`）を呼ぶ。
Rust は対象窓で許可されたパスの内容を読み、hash が違えば `CONFLICT` を返し、一致すればその内容を直接退避する。
退避に失敗した場合は保存に進まない。成功後も保存時に同じ版で照合する（ADR-039）。

`set_aside_body(path, content, base)` は、渡した本文を `recovery/discarded/` に直接書く。原稿の snapshot には触れない（ADR-040）。

[DECIDED: ADR-038 §3] 競合の解消（「自分の変更を残す」・その「もう一度試す」）の保存は `keepExternal: true` を付ける。

```ts
keepExternal?: boolean; // 既定 false
```

Rust は同じ command の中で、(1) ディスクを読んで hash が `expectedRevision`（外部の版 B）と違えば `CONFLICT`、
(2) B を履歴に `external` として必ず残す（重複でも残す）、(3) 版を書いている間にディスクが B から変わっていれば `CONFLICT`、
(4) 原本を書く、の順で行う。(2) で残せなければ原本を書かずに `EXTERNAL_NOT_KEPT`、B が 1 版の上限（10 MB）を超えるなら
`EXTERNAL_TOO_LARGE` を返す。ふだんの保存（`keepExternal` なし）では、版を残せなくても原本の保存は止めない（ADR-037 §6）。
Frontend は B を照合にだけ使い、保存が成功するまで原稿の基準版（`revision`）にしない。

[DECIDED: ADR-037 §4] 変更履歴の一覧・読み込み・戻す前の記録は、次の 3 つの command で行う（Frontend は `src/services/native-bridge/history.ts`。比べる画面と一緒に遅延読み込みする）。
どれも対象窓で許可されたパスだけを受ける。

```ts
listHistory(path: string): Promise<{ entries: HistoryEntry[]; incomplete: boolean }>;   // list_history
readHistoryVersion(path: string, id: string): Promise<HistoryContent>;                    // read_history_version
keepRestoreVersion(path: string, expected: DiskRevision): Promise<void>;                  // keep_restore_version

interface HistoryEntry { id: string; at: number; trigger: "open" | "external" | "save" | "leave" | "restore" | "discarded"; size: number }
interface HistoryContent { content: string; hasBom: boolean | null; lineEnding: "lf" | "crlf" | null; mixedLineEndings: boolean }
```

- `list_history` は版と `recovery/discarded/` の退避（`discarded`）を新しい順に返す。読めない・UTF-8 でない版は外すだけ。`incomplete` は残せなかった版があることを表す（一覧の先頭にだけ出す。ADR-037 §6）
- `read_history_version` の `id` は一覧の `id` だけを受け、その文書の履歴の外を指せない。`hasBom` / `lineEnding` が `null` なら記録が無い（退避など。戻すときは今の文書の値のまま）。`mixedLineEndings` は CRLF と LF が混ざった版で、全体は戻さない（AUTO-140）
- `keep_restore_version` はディスクの今の内容を `expected` と照合し、一致すれば重複でも `restore` の版として残す。照合が合わない・残せないときは失敗を返し、Frontend は戻さない（ADR-037 §1 の 4）

---

## 4. Rename

```ts
renameDocument(input: {
  from: string;
  toFilename: string;
}): Promise<{
  path: string;
}>
```

---

## 5. Archive

Archiveが論理方式の場合:

```ts
setArchived(input: {
  workspaceId: string;
  paths: string[];
  archived: boolean;
}): Promise<void>
```

metadata の書き込みを 1 回にまとめるため、相対パスは一覧で受け取る（ADR-024）。1 件のみの操作も、要素 1 つの一覧として渡す。

### 5.1 Pin

ピン止め（ADR-020）は `archived` と同様の形式とし、`.quiet/workspace.json` 内の相対パス一覧 `pinned` に保持する。`pinned` キーのない既存ファイルは空の一覧として読み込む。

```ts
setPinned(input: {
  workspaceId: string;
  paths: string[];
  pinned: boolean;
}): Promise<void>
```

---

## 6. File watcher event

```ts
type FileWatchEvent =
  | {
      type: "changed";
      path: string;
      modifiedAt: number;
      size: number;
    }
  | {
      type: "removed";
      path: string;
    }
  | {
      type: "renamed";
      from: string;
      to: string;
    };
```

---

## 7. Native dialogs

```ts
chooseWorkspace(): Promise<string | null>
chooseMarkdownFile(): Promise<string | null>

/** 競合・保存失敗・外部削除の退避用（ADR-029）。path は元のファイル。 */
saveMarkdownCopy(input: {
  path: string
  content: string
  lineEnding: "lf" | "crlf"
  hasBom: boolean
}): Promise<boolean> // 保存成功は true、キャンセルは false、失敗は NativeError

/** PDF の保存先を選ぶ（ADR-021）。キャンセルは null。 */
saveAsPdf(defaultName: string): Promise<string | null>
```

---

## 8. Reveal

```ts
revealInFileManager(path: string): Promise<void>

/** Workspace の外にあるフォルダやファイルを選択状態で表示する。中身に触れないため Workspace scope の判定は行わない（ADR-016 / ADR-021）。 */
revealPath(path: string): Promise<void>
```

Windows:

Explorer。

macOS:

Finder。

---

## 9. Error contract

```ts
type NativeErrorCode =
  | "NOT_FOUND"
  | "PERMISSION_DENIED"
  | "ALREADY_EXISTS"
  | "INVALID_FILENAME"
  | "CONFLICT"
  | "UNSUPPORTED_ENCODING"
  | "OUT_OF_SCOPE"
  | "IO_ERROR"
  | "EXTERNAL_NOT_KEPT"   // 競合の解消で外部の版を履歴に残せなかった。原本は書いていない（§3）
  | "EXTERNAL_TOO_LARGE"; // 外部の版が 1 版の上限を超え、履歴に残せない。再試行しても残せない（§3）
```

Messageはデバッグ用とUI用を分離してもよい。

---

## 10. Settings

```ts
loadAppSettings(): Promise<AppSettings>
saveAppSettings(settings: AppSettings): Promise<void>
```

FrontendでLocalStorageへバラバラに保存せず、ProductionではSettings serviceへ集約する案を推奨。

---

## 11. Window / 起動対象

[DECIDED: ADR-013]

```ts
type OpenTarget =
  | { kind: "workspace"; path: string }
  | { kind: "file"; path: string };

openInNewWindow(path: string): Promise<void>

/** Workspaceを新しいWindowで開く（ADR-016）。同一フォルダの重複は許す。 */
openWorkspaceInNewWindow(path: string): Promise<void>

/** 起動時に渡された対象を引き取る。2度目はnull。 */
takeLaunchTarget(): Promise<OpenTarget | null>

/** このWindowが開いている文書をNativeへ知らせる（U-021の判定に使う）。 */
registerDocumentWindow(path: string | null): Promise<void>

/** 実行中に届いた対象。自分のWindow宛だけを受け取る。 */
onOpenTarget(handler: (target: OpenTarget) => void): Promise<() => void>
```

Tabsを実装しないため、Multi-windowの責任はNative window layerへ置く。

どのWindowがどの文書を開いているかはNative側が持つ（`AppState.document_windows`）。
Frontendは開く・閉じるたびに `registerDocumentWindow` で通知する。

Workspace root・明示的に開いた単体ファイル（書込みスコープ）・watcher は Window ごとに持つ（`WindowState`、AUTO-073）。
コマンドは呼び出し元の Window の状態だけを使い、外部変更の通知もその Workspace を開いた Window へだけ送る
（`emit_to`／`getCurrentWindow().listen`）。別の Window で別の Workspace を開いても、既存の Window の保存と監視は変わらない。

[DECIDED: ADR-018] 外部から渡された対象の配り先も Native 側が決定する。Native が Window の
focus 順を保持し、「同一ファイルのWindow」→「最後にfocusしたWindow」→「Windowが無ければ新規作成」
の順で配る。Frontend への新しい IPC は追加されない。

受け取った側が Workspace を切り替えるかどうかは Frontend が判断し、App settings の
Workspace 履歴（ADR-016）のみに基づいて決定する。Native はファイルの所属を調べない。

---

## 12. Search

Quick Open:

FrontendでDocumentSummaryをFilter可能。

Search All:

Workspace規模次第で、

- Frontend scan
- Rust parallel scan
- Index

を選ぶ。

[DECIDED: U-013] Quick OpenとFindはMVP。Search AllはP1。

MVPではSearch Allを後回しにする推奨。

---

## 13. Export（ADR-021）

```ts
/**
 * 呼び出し元の Window の紙面を PDF として書き出す。
 * 何を紙面に載せるかは Frontend の `@media print` が決める。
 * 保存先は Save dialog で決めた絶対パスで、Workspace の外でもよい。
 */
exportPdf(path: string): Promise<void>

/** 書き出した PDF を OS の既定のアプリで開く。拡張子が `.pdf` でなければ `OUT_OF_SCOPE` を返す。 */
openPdf(path: string): Promise<void>
```

- Windows: WebView2 の `PrintToPdf` を使用する（A4 縦、余白 15mm、背景色あり、ヘッダ / フッタなし）。
- macOS / Linux: 未対応（`IO_ERROR` を返す）。
