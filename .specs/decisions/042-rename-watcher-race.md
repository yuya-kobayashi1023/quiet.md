# ADR-042 — Rename 進行中のファイル監視競合を状態機械で分離し、未保存原稿と新旧パスの実盤変化を保全する（#139 設計）

Status: Proposed（PR 1/2: 状態遷移表・不変条件・Rust/Frontend 責務境界・検証計画の設計。実装は PR 2。Refs #139）

## 背景

Issue #139 で、Quiet 内でノートを Rename している最中（`std::fs::rename(&from, &to)` 完了後、`rename_document` の IPC 応答が Frontend に返る前）に、ファイル監視（watcher）から旧パスの削除通知（`Removed(from)` → `documentService.handleExternalDelete(from)`）が届くと、次のデータ消失・状態破綻が起きることが確認された。

1. **復元確認中（`saveState === "recovered"`）の未保存原稿 M の消失（ケース A）**:
   - 未保存原稿 M はディスクには無く旧パスの `recovery/<blake3(from)>.json`（live 控え）にだけ存在する。
   - `rename_document` 応答前に `handleExternalDelete(from)` が届くと、`this.renaming` 中であっても無条件に `session.saveState` を `"missing"` へ上書きする（`src/services/document-service/index.ts:1136-1151`）。
   - その後の応答処理にある `if (current?.saveState === "recovered" && current.path !== session.path)`（`index.ts:1030`）が偽になり、live 控えが新パス `to` へ付け替えられない。再起動後に `to` を開くと旧ディスク内容が `clean` で開き、未保存原稿 M が失われる。
2. **Rename 中の追記 M の保存不能（ケース B）**:
   - `clean` から Rename 中に Editor へ追記した原稿 M に対して `Removed(from)` が届くと、Rename 完了後も新パス `to` の `saveState` が `"missing"`（「このファイルはエディタの外で削除されました。」）のまま固定され、自動保存も `Ctrl+S` も受け付けなくなる。
3. **発症窓の拡大と副次的な競合**:
   - v0.3.0 で `rename_document` 内に `state.history.relocate(&from, &to)`（最大 100 版の移動・掃除）および `workspace.json` 更新が入り（さらに #138 で `recovery/discarded/` 付け替えも加わる）、`std::fs::rename` から IPC 応答までの所要時間が watcher の 300ms デバウンス（`src-tauri/src/watcher/mod.rs:20`）を越える現実的な窓がある。
   - さらに、`std::fs::rename` 完了〜Frontend の live 控え付け替え完了の間でクラッシュすると新パスに live 控えが存在せず M を失う隙、`rename` 中の 4 秒定期控えタイマーが旧パス `from` へ書いて孤立控えを作る隙、Rename 中の未同期 IME 入力（`pendingEdit`）が `session.path` 切替で落ちる隙、ならびに新パス `to` に対する外部削除・外部変更や改名前後の `Changed(from)` / `Created(from)` の取り違えリスクがある。
   - 現行のモデル検査（`src/services/document-service/save-flow-model.test.ts:30`、G-063）は `rename()` を対象外としている。

本 ADR は `docs/playbooks/data-safety-pr.md` に従い、実装（PR 2）の前に以下を確定する。

- 1 行の不変条件
- 新しい真偽値フラグを足さない明示的な状態機械 **`RenameFlow`**
- 開始時の全状態 × Rename 中の監視イベント・ユーザー操作 × IPC 成否の全組合せ状態遷移表と「0 件損失」自己点検
- live 控え付け替えの Rust / Frontend 責務境界・失敗時ロールバック・クラッシュ保証範囲
- ADR-041（`deleteEpoch`・`NoticeWindow`・`SaveFlow`）・Issue #138・Issue #140（PR #143）との整合
- PR 2（実装 PR）での検証計画

---

## 決定

### 1. 不変条件（1 行）

> **`RenameFlow` が `from → to` の改名を完了して確定（`settling → idle`）するまで、旧パス `from` の監視通知で `session` を `missing`・`conflict`・再読込へ遷移させず、IPC 成功時は新パス `to` へ `session`・`stale`・live 控えを付け替えたうえで `to` の実盤変化（および改名前 `from` 変化）を `deleteEpoch` 規則で検証し、IPC 失敗時は旧パス `from`（不在かつ非 `ALREADY_EXISTS` 失敗時は要求先 `to` の既知版一致を含む）の実在・変更を検証して確定することで、どの順序でも画面の最新原稿 M と外部版を失わない。**

- 新しい真偽値フラグ（`isRenaming`、`sawOldDelete`、`suppressDelete` 等）は追加しない。現行の `private renaming: Promise<void> | null` を廃止し、純粋状態機械 **`RenameFlow`**（`src/domain/document/rename-flow.ts`）と完了待機バリア `private renameDone: Promise<void>` のみで管理する。
- 常設 UI・設定項目は増やさない（`principles.md` §11 (a)(b)(c)、`AGENTS.md` §4）。改名失敗時のタイトル復帰とインラインエラー表示（`App.tsx:905-916`）、および確定後の `missing` / `conflict` バナーは既存の表現をそのまま使う。

---

### 2. 状態機械の設計（`RenameFlow` — `src/domain/document/rename-flow.ts`）

#### 2.1 状態遷移図と各状態の性質

```text
  idle
    │ beginFlush（重複 rename 拒否・開始スナップショット固定）
    ▼
  flushing ──(flush 失敗 / canLeave 偽 / park 失敗 / 文書切替)──▶ idle（IPC 未送信・return false）
    │ beginRename（SaveFlow === idle & queueRecovery 完了 & canLeave 真）
    ▼
  renaming ──(IPC 成功 / IPC 失敗)──▶ settling ──(控え同期・必要時実盤収束照会完了)──▶ idle
    │                                    ▲  │
    └─(from/to の監視通知を               └──┘（照会中の targetPath 通知は
       RenamePathNotice に吸収)               deleteEpoch + NoticeWindow で再照会）
```

| `RenameFlow.phase` | `isRenameActive`（重複 `rename` 拒否） | `isRenameBlocking`（`canLeave = false`・`saveChain` / `setAside` / 定期控えを抑止） | 監視通知の扱い（`routeRenameNotice`） | 役割 |
|---|---|---|---|---|
| `idle` | `false` | `false` | 通常処理（`passthrough`） | 待機中 |
| `flushing` | `true` | **`false`**（`flush()` 内の `save()` をデッドロックさせない） | 通常処理（`passthrough`：ここで外部削除・変更が来たら `canLeave = false` になり IPC 前に中止） | 未確定書込（`SaveFlow`）・`dirty` 保存・`settled` 片付けの完了待ち、および `recovered` の最新本文を `from` の live 控えへ永続化 |
| `renaming` | `true` | `true` | `from` / `to` に一致する通知を `fromNotice` / `toNotice` に吸収（`session` と `deleteEpoch` は未変更）。他パスは `passthrough` | `native.renameDocument(from, toFilename)` の応答待ち |
| `settling` | `true` | `true` | `targetPath`（成功時は `result.path`、失敗時は `from`。契約外 `failAfter` 回復時は `key.to` へ切替）への `Removed` は `deleteEpoch` 更新＋`missing` 反映＋`window` 記録、`Changed` / `Created` は `window` 記録。成功後の旧パス `from`（`!isSamePath`）と他パスは `passthrough`（`session.path` 不一致で無視） | `syncPendingEdit`、`session`・`stale` 更新、live 控え同期・旧控え片付け、必要時の `documentRevision(targetPath)` 収束検証、および `clean` 実変更時の再読込完了まで `renameDone` を保持 |

#### 2.2 状態型と通知観測窓（`RenameFlow`・`RenamePathNotice`）

```ts
export interface RenameKey {
  from: string;
  /** 開始時に `from` の親ディレクトリと `toFilename` から導出した予測パス。 */
  to: string;
  loadId: number;
  op: number;
}

/**
 * Rename 中・確定照会中のパス単位の監視イベント観測窓。
 * ADR-041 の NoticeWindow と同じ直和型に、
 * 「改名前に変更→自己改名で削除（changed_then_removed）」と「削除なしの Created（created）」を区別する版を加える。
 */
export type RenamePathNotice =
  | { kind: "none" }
  | { kind: "created" }
  | { kind: "single"; revision: DiskRevision }
  | { kind: "multiple"; latest: DiskRevision }
  | { kind: "removed" }
  | { kind: "changed_then_removed"; latest: DiskRevision | null }
  | { kind: "removed_then_changed"; latest: DiskRevision | null };

export type RenameFlow =
  | { phase: "idle" }
  | { phase: "flushing"; from: string; to: string; loadId: number; op: number }
  | {
      phase: "renaming";
      key: RenameKey;
      fromNotice: RenamePathNotice;
      toNotice: RenamePathNotice;
    }
  | {
      phase: "settling";
      key: RenameKey;
      /** IPC 成功時は `result.path`、IPC 失敗時は `key.from`（契約外 `failAfter` 回復時は `key.to`）。 */
      targetPath: string;
      window: RenamePathNotice;
    };
```

`RenamePathNotice` の遷移規則（純粋関数 `recordPathNotice(prev, event)`）:

| 現在の `prev` | 届くイベント: `Changed(rev)` | 届くイベント: `Created` | 届くイベント: `Removed` |
|---|---|---|---|
| `none` | `single(rev)` | `created` | `removed` |
| `created` | `multiple(rev)` | `created` | `changed_then_removed(null)` |
| `single(r)` | `sameRevision(r, rev) ? single(r) : multiple(rev)` | `multiple(r)` | `changed_then_removed(r)` |
| `multiple(r)` | `multiple(rev)` | `multiple(r)` | `changed_then_removed(r)` |
| `removed` | `removed_then_changed(rev)` | `removed_then_changed(null)` | `removed` |
| `changed_then_removed(r)` | `removed_then_changed(rev)` | `removed_then_changed(r)` | `changed_then_removed(r)` |
| `removed_then_changed(r)` | `removed_then_changed(rev)` | `removed_then_changed(r)` | `changed_then_removed(r)` |

設計上の要点:

1. **`changed_then_removed` の区別（改名前外部変更の取りこぼし防止）**:
   - `std::fs::rename(from, to)` の直前に外部プロセスが `from` を `A → B` に書き換えて `Changed(from, B)` が届き、直後に自己 Rename の `Removed(from)` が届いた場合、`removed` へ潰すと「改名前に `from` が変わっており、その `B` が `to` へ移った」事実が消える。`changed_then_removed(B)` として保持することで、IPC 成功時に `documentRevision(to)` による実盤検証を必ず発火させる。
2. **パス同一判定（`isSamePath`）と厳密文字列一致（`!==`）の使い分け（Windows 大文字小文字のみの改名）**:
   - `isSamePath(a, b)`: 完全一致なら `true`。双方とも Windows 形式（`^[A-Za-z]:[\\/]` または `\\` を含む）のときは区切り文字正規化＋小文字化で比較（Rust `paths::same_path` と同規則）。それ以外（POSIX・ブラウザフォールバック）は完全一致のみ。
   - **監視通知の帰属判定**には `isSamePath` を使う。`isSamePath(from, to)` が真（同一名または Windows 大文字小文字のみの改名 `note.md → Note.md`）のときは、`from` と `to` が同一ファイルを指すため通知は `fromNotice` 1 箇所へ集約する。さらに、`isSamePath(from, result.path)` が真のときは高速経路へ入れず、通知の有無によらず IPC 成功時も `documentRevision(result.path)` で実在・変更を確認する（大文字小文字のみの改名・同名改名では `std::fs::rename` でファイルが消えないため、`Removed(from)` も自己 Rename 由来と断定しない）。
   - **live 控えのキー付け替え判定**には厳密一致 `result.path !== from`（Rust は `from != to`）を使う。`recovery_path`（`src-tauri/src/settings/mod.rs:130-133`）は `blake3(path)` かつ `Path::new(&snapshot.path) == doc_path` の厳密一致で照合するため、Windows の大文字小文字のみの改名でも `recovery/<blake3(note.md)>.json` から `recovery/<blake3(Note.md)>.json` への付け替えが必須である。
3. **`from` の開始条件と `flushing` フェーズ**:
   - `rename(toFilename)` 入口で同期的に `isRenameActive(this.renameFlow)` を検査し、進行中なら即 `return false`（多重・同時 `rename()` を 0 窓で排他する）。
   - `session === null` なら即 `return false`。
   - `flushing` へ遷移し、以下を順に完了させてから `renaming` へ進む（1 つでも崩れたら `idle` へ戻し `return false`、IPC 未送信）:
     1. `await this.flush()`（#140 / PR #143 統一待機: `syncPendingEdit(false)`、未確定 `SaveFlow` の決着待ち、`dirty` の保存）。`conflict` / `missing` / `save_error` は `flush()` が `false` を返して中止。
     2. `this.flow.phase !== "idle"` の場合（例: `SaveFlow` が `settled` で `clearSaved(from)` 完了待ち、または ADR-041 の `rechecking` / `failed` 収束待ち）は `await this.saveChain` で `SaveFlow` が `idle` へ戻るまで待機する。これにより `clearSaved(from)` 完了前に Rust が旧 live 控えを `to` へ誤移動する競合を防ぐ。
     3. `await this.queueRecovery(...)` で先行する控え操作をすべて排出し、`session.saveState === "recovered"` なら最新の `session.text` と `session.revision`（`base`）を `from` の live 控えへ永続化する（書込失敗時は `park()` と同様に改名を中止し `return false`、原本は動かさない）。
     4. `renaming` 遷移直前の同期区間で、`loadId === startedLoadId`・`this.session?.path === from`・`this.flow.phase === "idle"`・`this.canLeave === true` を最終検証する（`flushing` 中に外部削除・外部変更・文書切替・IME 入力・`acceptRecovered()` による `dirty` 化などが割り込んでいれば中止する）。
4. **IPC 成功時の確定規則（`renaming → settling → idle`）**:
   - `settling`（`targetPath = result.path`、`window = none`）へ遷移し、まず同一の同期区間で以下を確定する:
     1. **`this.syncPendingEdit(false)`**: `renaming` 中に始まった未同期 IME 入力（`path: from`）を、`session.path` 変更による Editor 再生成（`App.tsx:736`）の前に `session.text` へ取り込む（`clean` なら `dirty`、`recovered` なら `recovered` のまま）。
     2. **`this.stale`・`this.lastDiscarded` の追従**: `this.stale && this.staleFor(session)` なら `this.stale.path = result.path`（ADR-039）。`this.lastDiscarded?.path === from` なら `this.lastDiscarded.path = result.path`。
     3. **`patchSession({ path: result.path, filename: result.filename, title: result.title })`**: `saveState`（`clean` / `dirty` / `recovered`）と `text`・`revision`・`problem` は維持する。保留していた `Removed(from)` で `missing` に落とさない。
   - 次に **live 控えの同期（`queueRecovery`）**:
     - `current.saveState !== "clean"`（`recovered`・`renaming` 中の `edit` / `pendingEdit` による `dirty`・`renaming` 中の `acceptRecovered()` による `dirty` 等すべて）のとき、`writeSnapshot(result.path, current.text, current.revision)` を実行する。
     - `writeSnapshot(result.path, ...)` が成功し、かつ `result.path !== from` のときだけ防御的に `clearRecoverySnapshot(from)` を呼ぶ（Rust 側で移動済みなら冪等 no-op、ブラウザフォールバックや Rust 移動失敗時の後始末を兼ねる）。
     - `writeSnapshot(result.path, ...)` が失敗したときは `clearRecoverySnapshot(from)` を呼ばず、`RECOVERY_WARNING` を通知して `scheduleRecovery()` で次周期再試行を予約する（画面の `M'` と既永続化分を失わない）。
   - 次に **実ディスク検証要否の判定（`needsVerify`）**:
     - **検証不要（高速経路・追加 IO 0 回）**:
       `!isSamePath(from, result.path)` **かつ** `isSamePath(key.to, result.path)` **かつ** `toNotice.kind === "none"` **かつ** (`fromNotice.kind === "none"` || `fromNotice.kind === "removed"`)。
       ※純粋な自己 Rename 由来の `Removed(from)` はここで破棄する。なお、実ファイル監視が自己 Rename で `Created(to)` を発火する場合は `toNotice = created` となり下記の検証必須経路へ入る（正しさには影響しない）。実監視での `Created(to)` 発火頻度と高速経路の通過率は PR 2 で実測確認する。
     - **検証必須（`documentRevision(result.path)` 収束照会、最大 `MAX_RECHECK = 3` 回）**:
       上記以外すべて。すなわち (a) `toNotice.kind !== "none"`（`Removed(to)` / `Changed(to)` / `Created(to)` 等）、(b) `fromNotice` に変更・作成が含まれる（`created` / `single` / `multiple` / `changed_then_removed` / `removed_then_changed`：改名前変更が `to` へ移ったケースと改名後に `from` へ別ファイルが作られたケースを実盤 `to` で確実に分離）、(c) `isSamePath(from, result.path)` が真の場合（Windows 大文字小文字のみの改名および同名改名。通知の有無を問わない）、(d) `!isSamePath(key.to, result.path)`（予測パスと返却パスが異なる防御ケース）。
   - **収束照会規則（ADR-041 の統一 `deleteEpoch`・非フォールバック規則と完全対称）**:
     - ループ各回で `window` を `none` へ取り出し、`startedDeleteEpoch = this.deleteEpoch` を固定して `native.documentRevision(targetPath)` を呼ぶ。
     - **`NOT_FOUND`**: 過去通知（`fromNotice` / `toNotice` / `window`）へ**決してフォールバックせず**、`this.deleteEpoch += 1`・`conflictEpoch += 1`・`syncPendingEdit(false)`・`cancelAutosave()`・`session.saveState = "missing"`・`incoming = null`・`writeLatest(targetPath)`。照会中に `Changed` / `Created` が重なった場合のみ残り回数で更新後 `deleteEpoch` 固定の新規照会を行い、それ以外は即 `missing` で確定する（追加保存 0 回）。
     - **`Ok(now)`**: 反映直前に `this.deleteEpoch === startedDeleteEpoch` と `window` を検査する。
       - `this.deleteEpoch !== startedDeleteEpoch`（照会中に削除割り込み）→ 削除前読取 `now` を必ず失効させ、`window` が `none` / `removed` なら `missing` 確定、`removed_then_changed`（または変更・作成あり）なら `missing` 維持のまま更新後 `deleteEpoch` 固定の新規照会へ。
       - `this.deleteEpoch === startedDeleteEpoch` かつ `window` が `multiple` または不一致 `single` → 再照会。
       - `this.deleteEpoch === startedDeleteEpoch` かつ `window` が `none` または一致 `single(now)` → **実盤 `now` で収束**:
         - `session.saveState === "missing"` だった場合は「最後の `deleteEpoch` 更新後に開始した新規照会で実ディスク再作成 `now` を確認」したときに限り `conflict`（`incoming = now`、`conflictEpoch += 1`、`writeLatest(targetPath)`、追加保存 0 回）へ遷移する。
         - 非削除時は `noteNotice` と同じ基準で判定する: `now.contentHash === session.revision?.contentHash`、または `session.saveState !== "conflict"` かつ `now.contentHash === staleFor(session)?.contentHash` なら変化なし（現在の `clean` / `dirty` / `recovered` を維持）。
         - 既知版と異なる実変更だった場合: `syncPendingEdit(false)` 後、`session.saveState === "clean"` なら `settling` 内で内部読込（`reloadDocumentForSettling`、`saveChain` 非待機・`startedDeleteEpoch` 固定・最大 3 回収束）を実行する。読込完了直前にも `deleteEpoch`・`window`・`saveState === "clean" && !hasPendingEditFor(targetPath)` を再検査し、読込中に `NOT_FOUND` または `deleteEpoch` 更新があれば `missing`（`incoming = null`、`writeLatest`）、読込中に追記・IME 入力が入っていれば `syncPendingEdit(false)` 後に `conflict`（`incoming = doc.revision`、`writeLatest`）、読込中に別版通知があれば残り回数で再読込、いずれも無ければ `now` を反映して `clean` を確定する。`dirty` / `recovered` なら `conflict`（`incoming = now`、`conflictEpoch += 1`、`cancelAutosave()`、`writeLatest(targetPath)`、追加保存 0 回）へ同期遷移する。
     - **非 `NOT_FOUND` の読取失敗または上限 3 回未収束**:
       - `this.deleteEpoch !== startedDeleteEpoch` または `current.saveState === "missing"`（あるいは IPC 失敗時に `fromNotice` が `removed` / `changed_then_removed` で後続実在未確認）なら `missing`（`incoming = null`、`writeLatest(targetPath)`）を維持する。
       - 非削除時は未確認のまま `clean` / 黙認へ落とさない: `dirty` / `recovered` はもちろん、IPC 成功後の `clean` に対する検証・内部読込失敗でも `conflict`（`incoming = null`、`conflictEpoch += 1`、`writeLatest(targetPath)`、追加保存 0 回）へ遷移し、`rename()` 自体は `return true` で返して `App.tsx` の `workspaceService.refresh()` / `setActive(to)` を完了させる（既に原本は改名済みのため改名失敗としてタイトルを戻さない。同時に ADR-041 / G-063 の不変条件 I2 を守り未確認の `clean` を残さない）。IPC 失敗時の `clean` 読取失敗は元エラーを再送出する（未確認の上書き 0 回）。
   - すべての確定が済んだ同期区間で `renameFlow = IDLE` とし、`renameDone` を解決して `return true`。
5. **IPC 失敗時の確定規則（`renaming → settling → idle`）および契約外 `failAfter` 防御経路**:
   - **前提となる Rust コマンドの不変契約**: §2.3 のとおり、Rust `rename_document` は `std::fs::rename(&from, &to)` 成功後に後続処理（`relocate_recovery` 含む）で `?` を使わず `log::warn!` のみに留め、**コマンドとして `Err` を返さない（常に `Ok(RenameResult)` を返す）**。
   - `settling`（初期 `targetPath = key.from`、`window = none`）へ遷移し、`syncPendingEdit(false)` を実行する（`session.path` は `from` のまま）。
   - **明確な移動前拒否エラー（`ALREADY_EXISTS` / `INVALID_FILENAME`）**:
     - `!isSamePath(from, to)` のとき `toNotice` は別パスの通知なので破棄する（`isSamePath(from, to)` のときは `fromNotice` に集約済み）。`to` への回復照会は絶対に行わない（既存の別ファイル `to` へ誤乗り換えしないため）。
     - `fromNotice.kind === "none"` なら検証不要。非 `clean` なら `queueRecovery(() => this.writeLatest(from))` を実行し、元の `clean` / `dirty` / `recovered` のまま確定して元エラーを再送出する。
     - `fromNotice.kind !== "none"` なら上記 4 と同じ統一 `deleteEpoch`・非フォールバック規則で `documentRevision(from)` のみを収束照会し、実欠落（`NOT_FOUND` 等）なら `missing`（`writeLatest(from)`、追加保存 0 回）、実変更なら再読込／`conflict`、既知版一致なら現状態維持で確定し、元エラーを再送出する。
   - **その他の失敗（非 `ALREADY_EXISTS`・非 `INVALID_FILENAME`：`NOT_FOUND` / `IO_ERROR` / `PERMISSION_DENIED` 等、契約外の IPC 層異常・`failAfter` 模擬を含む）**:
     - `fromNotice` の有無によらず（Rust `std::fs::rename` は `from` 欠落時も `NativeError::from_io(&e, &to)` で `NOT_FOUND` を返し、また契約外の IPC 層異常で `fromNotice = none` のまま実体が `to` へ移っている可能性もあるため）、`documentRevision(from)` を照会する。
     - **実ディスクに `from` が残存（`Ok(now)`）**: 移動は起きていないため、`!isSamePath(from, to)` なら `toNotice` を破棄し、非 `clean` なら `writeLatest(from)` を実行したうえで、変化なしなら元の `clean` / `dirty` / `recovered` を維持、外部変更ありなら `clean` は再読込、`dirty` / `recovered` は `conflict`（`incoming = now`）へ遷移し、元エラーを再送出する。
     - **実ディスクに `from` が無い（`NOT_FOUND`）**:
       - **`!isSamePath(from, key.to)` のとき、`missing` 確定前の防御経路（契約外 `failAfter` 検出）として要求先 `key.to` の `documentRevision(key.to)` も照会する**:
         - **`key.to` が実在（`Ok(toNow)`）かつ `toNow.contentHash` がセッションの既知ディスク版と一致する場合**（`toNow.contentHash === session.revision?.contentHash`、または `staleFor(session)` が存在し `toNow.contentHash === staleFor(session)?.contentHash`）: 自分の改名結果が `key.to` へ移っていると判定し、**改名成功相当の `settling` 経路**へ回復する。すなわち `targetPath = key.to` とし、`session`（`path: key.to`・`filename: toFilename`・`title`）・`stale`・`lastDiscarded` を `key.to` へ付け替え、非 `clean` なら `queueRecovery` で **`key.to` へ最新本文 `M'` の live 控えを書き込み、成功した後にのみ `clearRecoverySnapshot(from)` で旧控えを掃除する**（`from` と `to` の控え分裂を防止。なお、実際に `fs::rename` が成功したこの経路では Rust `relocate_recovery` が `to` の既存孤立控えを先に退避済みである）。続けて `toNotice` / `fromNotice` / 照会中通知があれば上記 4 の統一 `deleteEpoch` 規則で収束検証して `idle (clean / dirty / recovered / conflict / missing)` を確定し、原本は既に `key.to` へ移動済みのため `renameFlow = IDLE`・`renameDone` 解決のうえ **`return true`** を返す（`App.tsx` の一覧・タイトル追従を完了させ、誤って `missing` 表示・旧タイトル戻しをしない）。
         - **`key.to` が `NOT_FOUND`、非 `NOT_FOUND` の確認不能エラー、または `Ok(toNow)` でも `toNow.contentHash` が既知ディスク版と不一致の場合**: `to` が自分の改名結果とは断定できない（`from` 外部削除と `to.exists()`〜`std::fs::rename` 間の外部新規作成による無関係な別ファイル `to` の可能性がある）ため、**`to` へは一切付け替えず（`to` のファイル本体も `to` の live 控えも一切触らない）**、過去通知へフォールバックせず `deleteEpoch`・`conflictEpoch` を進め、`from` が外部削除されたものとして **`idle (missing, incoming = null)`**（Editor 上の `A` / `M'` を保持し、`writeLatest(from)` で `from` の控えを保全、追加保存 0 回）へ遷移し、元エラーを再送出する。※改名直前に外部変更 `B` が `from` に入りそのまま `to` へ改名成功した上でさらに契約外の IPC `failAfter` が重なる二重異常（行 #32 と契約外 `failAfter` の同時発生）では、`toNow.contentHash` が未知の `B` となるため本規則により `from` 側 `missing` に倒れるが、Editor と `from` の live 控えに `A` / `M'` が残り、ディスク上の `to` には `B` が無傷で残るため双方ともデータ消失は 0 件である。
       - **`isSamePath(from, key.to)` のとき**: `from` と `key.to` が同一パスのため追加照会せず即 `missing`（`writeLatest(from)`、追加保存 0 回）へ遷移し、元エラーを再送出する。
     - 確定後に `renameFlow = IDLE`・`renameDone` を解決する（通常失敗時は元の `error` を再送出し `App.tsx` がタイトル復帰とインラインエラー表示を行う。上記 `failAfter` 回復時のみ `return true`）。

#### 2.3 Rust 側と Frontend 側の責務境界（live 控え付け替え・`Created` 転送・失敗時ロールバック）

| 責務 | 担当 | 理由・失敗時ルール |
|---|---|---|
| 原本のリネーム（`std::fs::rename`）・`self_writes.forget(&from)` / `forget(&to)`・`history.relocate`・`relocate_discarded`（#138）・`workspace.json` 追従 | Rust (`rename_document`) | **不変契約**: `std::fs::rename(&from, &to)`（`src-tauri/src/commands/document.rs:1023`）が成功した後は、新設する `relocate_recovery` を含め後続のすべての付随処理（`history.relocate` / `relocate_discarded` / `relocate_recovery` / `workspace.json` 更新）が失敗しても `?` を使わず `log::warn!` のみとし、**コマンドとして `Err` を返さない（常に `Ok(RenameResult)` を返す）**。原本は既に移動済みであり、後続処理の失敗でコマンドを `Err` にすると Frontend のタイトル復帰・`missing` 誤認・控え分裂を招くため。 |
| **live 控えの原子的付け替え（`settings::relocate_recovery(&app_data, &from, &to)`）** | **Rust (`rename_document`)**（＋ `browser-fallback.ts` で同等に実装） | `std::fs::rename` 直後〜IPC 応答前のクラッシュでも `recovered` 原稿 M を新パス `to` で確実に復元するため。`from == to`（厳密一致・no-op 改名）なら即 `Ok(())` で何もしない。`from != to`（Windows 大文字小文字のみ改名を含む）かつ `recovery_path(&app_data, &from) != recovery_path(&app_data, &to)` のとき: (1) `to` に無関係な孤立 live 控えが既存なら先に `discard_recovery(&app_data, &to)` で `recovery/discarded/` へ退避（ADR-040: 永久削除せず、かつ `to` を無関係な旧控えで乗っ取らない）、(2) `from` の live 控えが存在すれば `snapshot.path = to` に書き換えて `recovery_path(&app_data, &to)` へ `write_atomic` で書き込み、(3) **`to` への `write_atomic` が成功したあとにだけ** `clear_recovery(&app_data, &from)` で旧控えを消す。(4) 書込失敗時も上記不変契約に従い旧控えを消さず `log::warn!` に留め、`?` を使わず `Ok(RenameResult)` を返す（ロールバック方針: 原本移動済みのためコマンド失敗にせず、Frontend `settling` が `writeSnapshot(to)` を再実行・失敗時 `RECOVERY_WARNING`＋定期再試行する）。 |
| **Rename 中の追記 `M'` の live 控え同期と防御的後始末** | **Frontend (`DocumentService` `settling`)** | `renaming` 中にユーザーが編集した最新本文 `M'` は Rust 実行時点より新しいため、`settling` が `queueRecovery` 内で `writeSnapshot(to, M', base)` を実行し、成功時のみ `clearRecoverySnapshot(from)` を防御的に呼ぶ。`renaming` 中の定期控えタイマー（4 秒）は `isRenameBlocking` により旧パス `from` への書込を抑止し、`settling` に委ねる。 |
| **監視イベント（`Changed` / `Removed` / `Created`）の配送と状態確定** | **Frontend (`App.tsx` → `DocumentService` `RenameFlow`)** | `App.tsx:585-602` は `created` でも開いている文書または `RenameFlow` 対象パスの場合に `documentService.handleExternalCreate(event.path)` を呼ぶ（ADR-041 §2.3 と共有）。`RenameFlow` が `from` / `to` / `targetPath` の観測窓と `deleteEpoch` で一意に確定する。 |

#### 2.4 ロック順序と ADR-041・#138・#140 との整合

ロックの依存方向を次の非巡回順序（DAG）に固定し、デッドロックを構造的に不可能にする:

1. `rename(flushing)` → `flush()`（`saveChain`） → `queueRecovery`
2. `saveChain`（`enqueueSave` / `keepMine`）および `setAside` →（`isRenameBlocking` が真の間だけ）`renameDone` → `queueRecovery`
3. `rename(renaming / settling)` → `queueRecovery`（**`renaming` / `settling` は決して `saveChain` や `setAside` を待たない**）
4. `queueRecovery` は決して `saveChain` も `renameDone` も待たない。

他の設計との境界:

- **ADR-041（#104 / #105）**: 削除世代カウンタ **`deleteEpoch`**・`conflictEpoch`・`NOT_FOUND` 非フォールバック規則・`App.tsx` からの `Created` 転送を共有する。`SaveFlow` は内容書込と競合解消、`RenameFlow` はパス改名をそれぞれ単一正本として分担し、相互に排他する。
- **Issue #138（PR #142）**: #138 が `recovery/discarded/` の付け替え（`relocate_discarded`）を担い、本 ADR が live 控えの付け替え（`relocate_recovery`）と Rename 中の監視競合状態機械を担う。`rename_document` 内で `history.relocate` → `relocate_discarded` → `relocate_recovery` → `workspace.json` の順に呼び、いずれも `std::fs::rename` 後は非失敗・旧ファイル非削除で揃える。
- **Issue #140（PR #143）**: `canLeave` と `flush()` の待機基準を `!isRenameBlocking(this.renameFlow) && !isUnsettled(this.flow)` で一致させ、改名中・未確定書込中のいずれでも離脱前に必ず決着を待つ。
- **PR 2（実装）の着手順序**: 本 ADR は ADR-041 の `deleteEpoch`・`NoticeWindow`・`Created` 転送と #138 の `relocate_discarded` を前提にしているため、**ADR-042 の PR 2（実装）は、前提となる #104 PR 2/2（ADR-041 `deleteEpoch` 実装）および #138（PR #142 `relocate_discarded` 実装）のマージ後に着手する**。

---

### 3. 状態遷移表（全 44 行）

記号の定義:

- **`M`**: 改名開始時点の画面の原稿（`clean` 時はディスクと同内容 `A`、`recovered` 時は未保存原稿 `M`、`renaming` 中の追加入力・IME 同期後は **`M'`**）。
- **`A`**: `session.revision`（`clean` 時は現在盤、`recovered (stale)` 時は古い基準版 `base = A` でディスクは `D`）。
- **`from` / `to`**: 改名前パスと改名先パス（`to_res` は IPC が返した `result.path`）。
- **`B` / `C` / `E`**: 外部プロセスがディスクへ書いた版（`X` は改名後に旧パス `from` へ外部作成された別ファイル）。

#### Group A: `rename(toFilename)` 開始時の全状態（#1〜#12）

| # | 状態 | 来る出来事 | 次の状態 | 画面の原稿 M と外部版がどこに残るか |
|---|---|---|---|---|
| 1 | `idle`（`session === null`） | `rename(toFilename)` | `idle`（即 `return false`） | 文書未開放（変更なし） |
| 2 | `idle`（`clean`、`SaveFlow = idle`） | `rename(toFilename)` | `flushing` → `queueRecovery` 排出・`canLeave` 再検証 → **`renaming`**（`from, to` 固定、`fromNotice = toNotice = none`） | **M (= A)**: Editor ＋ ディスク `from` |
| 3 | `idle`（`dirty`） | `rename(toFilename)` | `flushing` → `flush()` が `from` へ保存。成功し `clean` になれば **`renaming`**。保存失敗（`save_error` / `conflict` / `missing`）なら `idle`（`return false`、IPC 未送信） | 成功時: **M** はディスク `from` ＋ Editor。失敗時: **M** は Editor ＋ live 控え（`from`）、外部版はディスク `from` |
| 4 | `idle`（`saving` または未確定 `SaveFlow`：`preparing` / `writing` / `verifying` / ADR-041 `checking` / `backing_up`） | `rename(toFilename)` | `flushing` → `flush()` が `saveChain` 決着まで待機（#140）。決着後に `clean` なら **`renaming`**、`dirty` なら再保存、`conflict` / `missing` / `save_error` なら `idle`（`return false`） | **M**: Editor ＋ live 控え（または保存済みディスク `from`）。未確定書込と `renameDocument` は決して並行実行しない |
| 5 | `idle`（`clean` だが `SaveFlow = settled` で `clearSaved(from)` 待ち、または `rechecking` / `failed`） | `rename(toFilename)` | `flushing` → `saveChain` と `queueRecovery` の完了を待って `SaveFlow === idle` を確認（`clearSaved(from)` 完了後に進む）。`clean` のままなら **`renaming`**、変化していれば再判定・中止 | **M**: Editor ＋ ディスク `from`（削除待ちの古い live 控えを `to` へ誤移動しない） |
| 6 | `idle`（`recovered`、通常または `stale`） | `rename(toFilename)` | `flushing` → ディスクへは自動保存せず（ADR-035）、`syncPendingEdit(false)`＋`queueRecovery` で最新 `M`（`base = A`）を `from` の live 控えへ永続化 → `canLeave` 再検証後 **`renaming`** | **M**: Editor ＋ live 控え（`from`、`base = A`）。**ディスク原本**: `from` に未変更のまま（通常 `A` / `stale` は `D`） |
| 7 | `flushing`（`recovered` の live 控え永続化が失敗） | `writeSnapshot(from)` が失敗 | `idle`（`recovered` 維持、`park()` と同様に警告表示、`return false`、IPC 未送信） | **M**: Editor ＋（直近永続化済みの live 控えがあれば `from`）。原本未移動・未書込 |
| 8 | `flushing`（待機中に外部削除・外部変更・文書切替・IME 開始・`acceptRecovered` 発生） | `Removed(from)` / `Changed(from)` / `open(other)` / `close()` / `markPendingEdit` / `acceptRecovered` | 監視通知は `passthrough` で通常反映。`canLeave` 偽または `path` / `loadId` 不一致（`acceptRecovered` による `dirty` 化含む）を検出し **`idle`**（`return false`、IPC 未送信。※`dirty` のみなら `flush()` ループが保存を試みる） | **M（追記あれば M'）**: Editor ＋ live 控え（`from`）。外部版はディスク `from`（削除時は外で削除済み） |
| 9 | `idle`（`conflict`） | `rename(toFilename)` | `idle`（`canLeave = false` で即 `return false`、IPC 未送信） | **M**: Editor ＋ live 控え（`from`）。**外部版**: ディスク `from` |
| 10 | `idle`（`missing`） | `rename(toFilename)` | `idle`（`canLeave = false` で即 `return false`、IPC 未送信） | **M**: Editor ＋ live 控え（`from`）。原本は外で削除済み |
| 11 | `idle`（`save_error`） | `rename(toFilename)` | `idle`（`canLeave = false` で即 `return false`、IPC 未送信） | **M**: Editor ＋ live 控え（`from`） |
| 12 | `flushing` / `renaming` / `settling`（改名進行中） | 2 本目の `rename(otherName)` | 現在の状態を維持（`isRenameActive === true` のため即 `return false`、二重 IPC 0 回） | **M（追記あれば M'）**: 1 本目の改名にのみ従い、二重改名による競合を起こさない |

#### Group B: `renaming` 中の監視イベント（#13〜#20）

| # | 状態 | 来る出来事 | 次の状態 | 画面の原稿 M と外部版がどこに残るか |
|---|---|---|---|---|
| 13 | `renaming`（`!isSamePath(from, to)`） | `Removed(from)`（自己 Rename 由来または真の外部削除） | `renaming` 継続（`fromNotice` を `recordPathNotice(..., Removed)` へ更新。`session` と `deleteEpoch` は変更しない） | **M（追記あれば M'）**: Editor ＋ live 控え（`from`、Rust 移動後は `to`）。`recovered` / `dirty` が `missing` へ上書きされない |
| 14 | `renaming`（`!isSamePath(from, to)`） | `Changed(from, rev)` または `Created(from)`（改名前変更、または改名後に `from` へ別ファイル `X` 作成） | `renaming` 継続（`fromNotice` を更新。`session` の再読込・競合遷移は行わない） | **M（追記あれば M'）**: Editor ＋ live 控え。IPC 応答後の `settling` で `to` / `from` の実盤を検証する |
| 15 | `renaming`（`!isSamePath(from, to)`） | `Changed(from, B)` のあとに `Removed(from)`（改名前変更＋自己 Rename 削除） | `renaming` 継続（`fromNotice = changed_then_removed(B)`。変更の事実を `removed` で消さない） | **M（追記あれば M'）**: Editor ＋ live 控え。**外部版 `B`**: `to` へ移動済み（IPC 成功時に `settling` が必ず検出） |
| 16 | `renaming`（`!isSamePath(from, to)`） | `Removed(from)` のあとに `Created(from)` / `Changed(from, X)`（自己 Rename 後に別ファイル `X` が `from` へ作成、または IPC 失敗時に `from` が削除→再作成） | `renaming` 継続（`fromNotice = removed_then_changed(X / null)`） | **M（追記あれば M'）**: Editor ＋ live 控え。IPC 成功時は `to` を検証して `X` を誤適用せず、IPC 失敗時は `from` を検証して `X` を検出 |
| 17 | `renaming`（`!isSamePath(from, to)`） | `Removed(to)`（`fs::rename` 後の新パス外部削除、または改名前削除の遅延通知） | `renaming` 継続（`toNotice` を `removed` / `changed_then_removed` へ更新。`from` の削除抑止に巻き込まない） | **M（追記あれば M'）**: Editor ＋ live 控え。IPC 成功時に `settling` が `documentRevision(to)` で実削除と遅延通知を判別 |
| 18 | `renaming`（`!isSamePath(from, to)`） | `Changed(to, C)` または `Created(to)`（新パス外部変更、または自己 Rename の `Created(to)`） | `renaming` 継続（`toNotice` を更新） | **M（追記あれば M'）**: Editor ＋ live 控え。**外部版 `C`**: ディスク `to`（IPC 成功時に `settling` が実盤照合） |
| 19 | `renaming`（`isSamePath(from, to)`：Windows 大文字小文字のみ改名または同名改名） | `Removed` / `Changed` / `Created`（`from` または `to`） | `renaming` 継続（`fromNotice` へ集約記録。大文字小文字改名・同名改名では `Removed` でも自己改名とみなさない） | **M（追記あれば M'）**: Editor ＋ live 控え。IPC 成否を問わず `settling` が `documentRevision(targetPath)` で実盤検証（IPC 成功時は通知なしでも行 #36 で検証） |
| 20 | `renaming` | 無関係なパス `other` の `Removed` / `Changed` / `Created` | `renaming` 継続（`passthrough`、`opening` にのみ記録） | 変更なし |

#### Group C: `renaming` / `settling` 中のユーザー操作・ライフサイクル（#21〜#27）

| # | 状態 | 来る出来事 | 次の状態 | 画面の原稿 M と外部版がどこに残るか |
|---|---|---|---|---|
| 21 | `renaming` / `settling` | 本文編集 `edit(M')`（ケース B を含む） | 継続し `session.text = M'`・autosave / recovery 予約。**`renaming` 中**は開始条件と `fromNotice` 吸収により `clean` / `dirty` / `recovered` のみに到達（`clean → dirty`、`recovered` は維持）。**`settling` 中**は実盤検証により `conflict` / `missing` にも到達し得る（`clean → dirty`、`recovered` / `conflict` / `missing` は維持） | **M'**: Editor ＋ `session.text`（`settling` の `queueRecovery` で `targetPath` の live 控えへ即時永続化） |
| 22 | `renaming` / `settling` | 未同期 IME 入力 `markPendingEdit(from, loadId, readText)` | `renaming` / `settling` 継続。`pendingEdit` 保持（`clean` なら `dirty`）。`settling` で `session.path` 変更前に `syncPendingEdit(false)` を必須実行 | **M'**: Editor（変換中テキスト）→ `settling` で `session.text` へ取り込み＋`targetPath` の live 控えへ永続化（Editor 再生成で失わない） |
| 23 | `renaming` / `settling` | `save()`（`Ctrl+S`）または 700ms autosave 発火 | `enqueueSave()` が `renameDone` を待機（`isRenameBlocking` 中は `performSave` 未開始）。`idle` 確定後に `targetPath` へ保存（`missing` / `conflict` 確定なら保存しない） | **M（追記あれば M'）**: Editor ＋ live 控え → 確定後に `to`（失敗時は `from`）へ保存（`missing` / `conflict` 時は原本未上書き） |
| 24 | `renaming` / `settling` | 4 秒定期控えタイマー（`recoveryTimer`）発火 | `isRenameBlocking === true` のため旧パス `from` への書込を行わずスキップ（`settling` の `writeLatest(targetPath)` に委譲） | **M（追記あれば M'）**: Editor ＋ 既存の live 控え。旧パス `from` へ孤立控えを作らない |
| 25 | `renaming` / `settling`（開始時 `recovered`） | `acceptRecovered()` | `renaming` / `settling` 継続。`saveState: "dirty"`、autosave 予約（`saveChain` は `renameDone` 待ち）。`settling` が `saveState !== "clean"` として `to` へ live 控えを同期したあとに保存が走る | **M（追記あれば M'）**: Editor ＋ live 控え（`to`、`base = A`）→ 確定後に `to` へ保存（`stale` なら `stale.path = to` で競合検知） |
| 26 | `renaming` / `settling` | `discardRecovered()` / `reloadFromDisk()` / `restore()` / `undoDiscardRecovered()` | `restore` / `undoDiscardRecovered` は `isRenameBlocking` で即 `return false`。`discardRecovered` / `reloadFromDisk` はユーザーの明示操作が無言で消えないよう、PR 2 で `isRenameBlocking` 中の UI 操作抑止（ボタン disabled）およびサービス入口で `renameDone` 完了後に確定済みの新 `session`（同一 `loadId`・対象状態の再検証）に対して判定する方針とする（別文書へ切替または対象外状態へ遷移済みの場合のみ中止し `M` を捨てない） | **M（追記あれば M'）**: Editor ＋ live 控え（旧パス `from` を誤読せず、明示操作も無言消滅させず、`M` を誤破棄しない） |
| 27 | `renaming` / `settling` | `flush()` / 文書切替 `open(other)` / `close()` / 破棄して閉じる `close(discard)` | `canLeave = false` のため `flush()`・`open`・`close()`・`setAside()` は `renameDone` 完了まで待機し、確定後の状態（`clean` / `dirty` / `recovered` / `conflict` / `missing`）で続行または離脱中止。`close(discard)` は `isRenameBlocking` で即 `return false` | **M（追記あれば M'）**: 改名確定・live 控え付け替え後にのみ保存・`park()`・終了確認へ進む（#140 と完全統一） |

#### Group D: IPC 応答後の確定（`renaming → settling → idle`、#28〜#44）

| # | 状態 | 来る出来事 | 次の状態 | 画面の原稿 M と外部版がどこに残るか |
|---|---|---|---|---|
| 28 | `renaming`（開始時 `clean`、途中追記なし） | IPC 成功（`to_res`、`!isSamePath(from, to_res)`）、`toNotice = none`、`fromNotice = none` または `removed` | `settling` → `session.path = to_res`、`fromNotice` 破棄、追加照会 0 回 → **`idle (clean)`**（`return true`） | **M (= A)**: Editor ＋ ディスク `to_res` |
| 29 | `renaming`（開始時 `recovered` または `recovered (stale)`、途中追記なし／あり `M'`、途中 `acceptRecovered` 含む） | IPC 成功（`to_res`、`!isSamePath`）、`toNotice = none`、`fromNotice = none` または `removed`（**#139 ケース A 主経路**） | `settling` → `syncPendingEdit(false)` → `stale.path = to_res`・`session.path = to_res` → `queueRecovery` で `to_res` へ最新 `M` / `M'`（`base = A`）を永続化し成功後に `from` 控えを削除 → **`idle (recovered / dirty)`**（`return true`） | **M / M'**: Editor ＋ live 控え（`to_res`、`base = A`、Rust 移動＋Frontend 同期）。再起動後に `to_res` を開くと確実に復元される。**外部版**: ディスク `to_res`（未変更） |
| 30 | `renaming`（開始時 `clean`、途中 `edit(M')` または `markPendingEdit` で `dirty`） | IPC 成功（`to_res`、`!isSamePath`）、`toNotice = none`、`fromNotice = none` または `removed`（**#139 ケース B 主経路**） | `settling` → `syncPendingEdit(false)` → `session.path = to_res`（`saveState = "dirty"` 維持）→ `queueRecovery` で `to_res` へ `M'` を永続化（成功後に `from` 控え防御削除）→ **`idle (dirty)`**（待機中の `save()` / autosave が `to_res` へ保存、`return true`） | **M'**: Editor ＋ live 控え（`to_res`）→ 保存後にディスク `to_res` |
| 31 | `renaming`（`!isSamePath`） | IPC 成功（`to_res`）、`fromNotice` に変更・作成あり（`single` / `multiple` / `created` / `changed_then_removed` / `removed_then_changed`）：**改名後に別ファイル `X` が `from` へ作られたケース** | `settling` → パス・live 控え同期後、`documentRevision(to_res)` を実行 → ディスク `to_res` は既知版（`A` または `stale.disk`）と一致 → `from` の別ファイル `X` を誤適用せず **`idle (clean / dirty / recovered)`**（`return true`） | **M / M'**: Editor ＋ live 控え（非 `clean` 時）またはディスク `to_res`。`from` の別ファイル `X` に汚染されない |
| 32 | `renaming`（`!isSamePath`） | IPC 成功（`to_res`）、`fromNotice` に変更・作成あり（特に `changed_then_removed(B)`）：**`fs::rename` 前に外部変更 `B` が `from` へ入り、そのまま `to_res` へ移ったケース** | `settling` → パス・live 控え同期後、`documentRevision(to_res)` を実行 → 実盤 `B`（既知版・`stale` と不一致）を検出。`clean` なら内部再読込で `B` を反映し **`idle (clean)`**、`dirty` / `recovered` なら **`idle (conflict, incoming = B)`**（`writeLatest(to_res)`、追加保存 0 回、`return true`） | **M / M'**: `dirty` / `recovered` 時は Editor ＋ live 控え（`to_res`）。**外部版 `B`**: ディスク `to_res`（`clean` 時は Editor にも反映、未保存時は上書き 0 回） |
| 33 | `renaming`（`!isSamePath`） | IPC 成功（`to_res`）、`toNotice` が `removed` / `changed_then_removed`：**`fs::rename` 後に `to_res` が実際に外部削除されたケース** | `settling` → パス・live 控え同期後、`documentRevision(to_res)` が `NOT_FOUND` を返す → 過去通知へフォールバックせず `deleteEpoch`・`conflictEpoch` 更新 → **`idle (missing, incoming = null)`**（`writeLatest(to_res)`、追加保存 0 回、`return true`） | **M / M'**: Editor ＋ live 控え（`to_res`）。新パスの実削除を取りこぼさず、待機中の保存も原本を再作成しない |
| 34 | `renaming`（`!isSamePath`） | IPC 成功（`to_res`）、`toNotice` が `removed`：**改名前に存在した旧 `to` 削除の遅延 `Removed(to)` が届いたケース（実盤 `to_res` は存在）** | `settling` → パス・live 控え同期後、`documentRevision(to_res)` が実盤 `now` を返す → 既知版一致なら **`idle (clean / dirty / recovered)`**（誤って `missing` にしない）、異なれば再読込／`conflict`（`return true`） | **M / M'**: Editor ＋ live 控え（またはディスク `to_res`） |
| 35 | `renaming`（`!isSamePath`） | IPC 成功（`to_res`）、`toNotice` が `single(C)` / `multiple(C)` / `created` / `removed_then_changed`：**`fs::rename` 後に `to_res` が外部変更 `C`（または自己 Rename の `Created(to)`）されたケース** | `settling` → パス・live 控え同期後、`documentRevision(to_res)` が `now` を返す。既知版・`stale.disk` と一致（自己 Rename の `Created(to)` 等）なら現状態維持。実変更 `C` なら `clean` は再読込、`dirty` / `recovered` は **`idle (conflict, incoming = C)`**（`writeLatest(to_res)`、追加保存 0 回、`return true`） | **M / M'**: Editor ＋ live 控え（`to_res`）。**外部版 `C`**: ディスク `to_res`（未保存時は上書き 0 回。※`to.exists()`〜`std::fs::rename` 間の既存 TOCTOU 上書きは §4.1 境界 4） |
| 36 | `renaming`（`isSamePath(from, to_res)`：Windows 大文字小文字のみ改名 `note.md → Note.md` または同名改名） | IPC 成功（`to_res`）、`fromNotice` なし／あり | `settling` → パス・`stale` 更新（`to_res !== from` なら live 控えを新ハッシュ鍵へ付け替え、同名改名 `to_res === from` なら同一鍵へ最新 `M'` を同期し旧控え削除なし）。高速経路（`!isSamePath` 必須）には入らず、**通知の有無によらず `documentRevision(to_res)` で実在・変更を検証** → **`idle (clean / dirty / recovered / conflict / missing)`**（`return true`） | **M / M'**: Editor ＋ live 控え（大文字小文字改名は `Note.md` の新ハッシュ鍵、同名改名は同一鍵）。実削除・実変更も取りこぼさず、再起動復元も保つ |
| 37 | `settling`（IPC 成功後の `writeSnapshot(to_res)` 失敗） | App Data 書込エラー | 旧パス `from` の控えを消さず（Rust 側で移動済みなら `to_res` に開始時版が残存）、`RECOVERY_WARNING` 通知＋`scheduleRecovery()` で再試行予約。実盤検証と状態確定は継続 → **`idle`** | **M'**: Editor（メモリ）＋ 次周期再試行（既永続化済み `M` は Rust 移動先 `to_res` または未削除 `from` に残存） |
| 38 | `settling`（`documentRevision(targetPath)` 照会中） | `Removed(targetPath)` 割り込み（＋後続の遅延 `Changed` / `Created` 通知重複を含む） | `deleteEpoch`・`conflictEpoch` 更新、`syncPendingEdit(false)`、`saveState = "missing"`、`incoming = null`、`window` を `removed` / `removed_then_changed` へ。削除前読取 `now` は `this.deleteEpoch !== startedDeleteEpoch` で失効。後続変更なしなら即 **`idle (missing)`**、`removed_then_changed` なら更新後 `deleteEpoch` 固定の新規照会で実再作成 `E` のみ `idle (conflict, incoming = E)`（遅延通知は `idle (missing)`、追加保存 0 回） | **M / M'**: Editor ＋ live 控え（`targetPath`、`writeLatest`）。ADR-041 と完全対称に遅延通知による `missing` 解除を防ぐ |
| 39 | `settling`（`documentRevision(targetPath)` または `clean` 内部再読込中） | 非 `NOT_FOUND` の IO 失敗または `MAX_RECHECK = 3` 回で未収束 | 削除観測済み（`deleteEpoch` 変化・`missing`・IPC 失敗時 `fromNotice = removed`）なら過去通知へフォールバックせず **`idle (missing, incoming = null)`**。非削除時は未確認の `clean` を残さず、IPC 成功後の `clean` 検証・内部再読込失敗および `dirty` / `recovered` の検証失敗のいずれも **`idle (conflict, incoming = null)`**（`writeLatest`、追加保存 0 回。IPC 成功後は `return true` で `App.tsx` の一覧・metadata 追従を完了させ、IPC 失敗後は元エラー再送出） | **M / M'**: Editor ＋ live 控え（`targetPath`）。確認不能なディスクを黙って上書きせず、改名済みタイトルも誤って元へ戻さない |
| 40 | `renaming` | IPC 失敗（`ALREADY_EXISTS` / `INVALID_FILENAME`：移動未発生が確定するエラー）、`fromNotice = none`（かつ `!isSamePath` または `toNotice = none`） | `settling`（`targetPath = from`）→ `syncPendingEdit(false)`、`session.path = from` 維持、非 `clean` なら `writeLatest(from)` → **`idle (clean / dirty / recovered)`**（元エラー再送出） | **M / M'**: Editor ＋ live 控え（`from`）またはディスク `from`。`toNotice` による誤遷移なし |
| 41 | `renaming` | IPC 失敗で `documentRevision(from)` が `NOT_FOUND`（`NOT_FOUND` / 非 `ALREADY_EXISTS`・非 `INVALID_FILENAME` エラー、または `ALREADY_EXISTS` 等＋`fromNotice` が `removed` / `changed_then_removed`、または契約外の IPC 層異常・`failAfter` 模擬） | `settling`（初期 `targetPath = from`）→ `syncPendingEdit(false)`。**① 契約外 `failAfter` 防御経路**（非 `ALREADY_EXISTS`・非 `INVALID_FILENAME` 失敗かつ `!isSamePath(from, key.to)` のとき、`missing` 確定前に要求先 `key.to` の `documentRevision(key.to)` を照会し、**`Ok(toNow)` かつ `toNow.contentHash` が既知ディスク版（`session.revision?.contentHash` または `staleFor(session)?.contentHash`）と一致した場合に限り**）: 改名成功相当へ回復（`targetPath = key.to`、`session`・`stale`・`lastDiscarded` を `key.to` へ更新、非 `clean` なら `key.to` へ最新 `M'` の live 控え書き込み後にのみ `from` 控えを掃除し控え分裂を防止、`to` の実盤を統一 `deleteEpoch` 規則で検証 → **`idle (clean / dirty / recovered / conflict / missing)`**、`return true`）。**② 上記以外**（`ALREADY_EXISTS` / `INVALID_FILENAME`、`isSamePath`、`from`・`to` ともに `NOT_FOUND`／`to` 確認不能、または **`toNow.contentHash` が既知ディスク版と不一致**）: 外部作成の別ファイル `to` へ誤乗り換えしないよう **`to` へは一切付け替えず（`to` 本体も `to` 側 live 控えも触らない）**、過去通知へフォールバックせず `deleteEpoch`・`conflictEpoch` 更新 → **`idle (missing, incoming = null)`**（`writeLatest(from)`、追加保存 0 回、元エラー再送出。※改名前外部変更 `B` の移動（行 #32）と契約外 `failAfter` の二重異常でも `from` 側 `missing` に倒れるが、Editor＋`from` 控えに `A` / `M'`、ディスク `to` に `B` が無傷で残り消失 0 件） | **M / M'**: ① 回復時は Editor ＋ live 控え（`to`、`from` 控え掃除済み。実在する文書を誤って `missing` 表示しない）。② 実削除・`to` 既知版不一致時は Editor ＋ live 控え（`from`、待機中の保存も `from` を再作成しない）。外部作成 `to` や二重異常時の `to` 上の `B` も無傷のまま触らない |
| 42 | `renaming` | IPC 失敗（任意エラー）＋ `documentRevision(from)` で実盤 `from` が存在し `B` へ変化（`fromNotice` に変更・作成あり、または非 `ALREADY_EXISTS`・非 `INVALID_FILENAME` 失敗時の照会） | `settling`（`targetPath = from`）→ `documentRevision(from)` が実盤 `B` で収束。`clean` なら内部再読込で **`idle (clean)`**、`dirty` / `recovered` なら **`idle (conflict, incoming = B)`**（`writeLatest(from)`、追加保存 0 回、元エラー再送出） | **M / M'**: `dirty` / `recovered` 時は Editor ＋ live 控え（`from`）。**外部版 `B`**: ディスク `from`（上書き 0 回） |
| 43 | `renaming` | IPC 失敗（`NOT_FOUND` / `IO_ERROR` / `PERMISSION_DENIED` 等）だが、照会時点の `documentRevision(from)` で `from` が実在し既知版と一致（例: 移動未発生エラー、一時的な削除→同一内容再作成や親以外の `NOT_FOUND`） | `settling`（`targetPath = from`）→ `documentRevision(from)` が既知版で収束（`!isSamePath` なら `toNotice` 破棄）→ 誤って `missing` にせず **`idle (clean / dirty / recovered)`**（非 `clean` なら `writeLatest(from)`、元エラー再送出） | **M / M'**: Editor ＋ live 控え（`from`）またはディスク `from` |
| 44 | `renaming`（`!isSamePath(from, to)`） | IPC 失敗（`ALREADY_EXISTS` / `INVALID_FILENAME`）＋ **`toNotice` のみあり**（`fromNotice = none`） | `settling`（`targetPath = from`）→ `toNotice` は別パスの通知のため破棄（`to` への回復照会もしない）→ **`idle (clean / dirty / recovered)`**（非 `clean` なら `writeLatest(from)`、元エラー再送出） | **M / M'**: Editor ＋ live 控え（`from`）。`to` の削除・変更を `from` セッションへ誤適用しない |

---

### 4. クラッシュ・置換時の保証範囲、反例探し（ORG-010）、自己点検

#### 4.1 保証する範囲と保証しない範囲（境界）

- **保証する範囲**:
  1. **プロセス生存中**: どの監視通知順序・IPC 成否・途中編集・IME 入力・離脱要求でも、最新原稿 `M` / `M'` は Editor ＋ `session.text` と `targetPath` の live 控え予約に保持され、未確認の外部版を上書きせず、削除済み原本を再作成しない。
  2. **クラッシュ／強制終了時**: `flushing` 完了時点で永続化済みだった `recovered` 原稿 `M` は、Rust `rename_document` の `std::fs::rename(&from, &to)` 直後の `relocate_recovery` により `to` へ原子的に付け替えられる（`write_atomic` 完了後にのみ旧控えを削除）。移動先に無関係な孤立 live 控えがあった場合は永久削除せず `recovery/discarded/` へ退避する。
- **保証しない範囲（既知の物理境界）**:
  1. `std::fs::rename(&from, &to)` 完了から `relocate_recovery` の `write_atomic` 完了までの極小窓（数ミリ秒）でプロセスが強制終了した場合、原本は `to`、live 控えは `from` に残る（OS の複数ファイル操作は単一トランザクションにできないため）。この場合は `from` の live 控え自体は消されずに App Data に残存する。
  2. `renaming` 中に追記された未永続化の打鍵 `M'` について、`renaming` 中は 4 秒定期控えタイマーを抑止するため、`settling` の `writeSnapshot(to)` 完了前にプロセスが強制終了した場合は、ADR-041 §4.1 と同じく直近永続化済みの版 `M`（`clean` 開始ならディスク原本）までの復旧となる。`rename_document` は `history.relocate`（最大 100 版）等の付随処理を含むため、この未永続化窓の長さ（`history.relocate` 最大 100 版を含む `rename_document` 所要時間）を PR 2 で実測確認する。
  3. 監視通知が一切届かず、かつ `toNotice = none`・`fromNotice = none / removed` のまま、改名完了と並行して外部変更が起きて通知自体が欠落したケースは、次回の保存照合（`expectedRevision`）または後続の監視通知で検出する。
  4. **`rename_document` の `to.exists()` から `std::fs::rename` までの TOCTOU 上書き（既存の穴）**: 現行の `rename_document`（`src-tauri/src/commands/document.rs:1015-1023`）は `to.exists()` を確認してから `std::fs::rename(&from, &to)` を呼ぶ。Windows の `std::fs::rename` は既存の移動先を置換するため、`to.exists()` 通過後から `std::fs::rename` 実行までの窓に外部プロセスが新規作成した `to` は黙って上書きされる（本 ADR で導入した穴ではなく既存の制約）。この窓で上書きされた外部版は、行 #35 および §4.4 の「外部版 `C`: ディスク `to_res`」「取りこぼし 0 件」の保証対象外とする。PR 2 または別 issue で置換禁止移動（Windows の `MoveFileExW(..., 0)` 等）への置き換えを検討可能とする。

#### 4.2 中間クラッシュ点ごとのディスク状態と再起動リカバリ

| クラッシュ点 | 原本ディスク | App Data の live 控え | 再起動時の挙動 |
|---|---|---|---|
| (a) `flushing` 中または `std::fs::rename` 実行前 | `from`（未変更） | `from` に直近永続化済み `M`（`clean` 時は無し） | `from` を開くと `M` を復元（または `clean` で開く） |
| (b) `std::fs::rename` 完了後、`relocate_recovery` の `to` `write_atomic` 前 | `to`（移動済み） | `from` に永続化済み `M`（消えていない） | 極小窓（§4.1 境界 1）。App Data の `recovery/` に `from` 控えは残存 |
| (c) `relocate_recovery` の `to` `write_atomic` 完了後、`from` 控え削除前 | `to`（移動済み） | `to` と `from` の双方に `M`（`base = A`） | `to` を開くと `M` を `recovered`（または `recovered (stale)`）で確実に復元 |
| (d) `relocate_recovery` 完了後、IPC 応答／`settling` 前 | `to`（移動済み） | `to` に `M`（`base = A`）、`from` 控えは削除済み | `to` を開くと `M` を確実に復元（`renaming` 中の未永続化追記 `M'` は §4.1 境界 2） |
| (e) `settling` の `writeSnapshot(to, M')` 完了後 | `to`（移動済み） | `to` に最新 `M'`（`base = A`） | `to` を開くと最新 `M'` を確実に復元 |

#### 4.3 反例探しの結果（`docs/playbooks/data-safety-pr.md` 手順 4・ORG-010）

本設計の策定時に、元の不具合（#139 の `Removed(from)` 競合）と同種の順序・失敗・OS 差異を反例として洗い出し、すべて §2・§3 の表へ組み込んだ。

| # | 洗い出した反例（同じ種類の順序・失敗） | 当てはめた表の行・対処 |
|---|---|---|
| 1 | **改名直前の外部変更 `Changed(from, B)` → 自己 Rename `Removed(from)`**: `fromNotice` を `removed` で上書きすると `B` が `to` へ移ったことを見逃し、`clean` の画面とディスクが食い違う（I2 違反）。 | 行 #15・#32：`RenamePathNotice` に `changed_then_removed` を設け、IPC 成功時に `documentRevision(to)` で必ず実盤を検証する。 |
| 2 | **改名前に存在した旧 `to` 削除の遅延 `Removed(to)` が `renaming` 中に到着**: 通知だけで `to` を `missing` にすると、実在する新ファイルが誤って `missing` になる。 | 行 #17・#34：`toNotice = removed` は `settling` で `documentRevision(to)` を呼び、実削除（`NOT_FOUND` → `missing`）と遅延通知（実在 → 維持）を分離する。 |
| 3 | **Windows の大文字小文字のみの改名（`note.md → Note.md`）**: `paths::same_path` は真（ファイルは消えない）なのに、`blake3(path)` と `Path::eq` は別キーになる。 | 行 #19・#36：通知帰属は `isSamePath`（高速経路へ入れず通知の有無によらず `documentRevision(to_res)` で実盤検証）、live 控え付け替えは厳密一致 `result.path !== from` で新ハッシュ鍵へ付け替える。 |
| 4 | **`SaveFlow = settled`（`clearSaved(from)` 完了待ち）中に `rename()` を開始**: `canLeave` は真だが旧 live 控えがまだ消えておらず、Rust が古い控えを `to` へ移してしまう。 | 行 #5：`flushing` で `SaveFlow === idle`（`saveChain`）と `queueRecovery` の完了を待ってから `renaming` へ入る。 |
| 5 | **移動先 `to` に過去の別ファイルの孤立 live 控えが残っている状態で `clean` な `from` を `to` へ改名**: 再起動時に `to` が別ファイルの旧控えで乗っ取られる。 | §2.3・§4.1：Rust `relocate_recovery` が移動先 `to` の既存孤立控えを永久削除せず `recovery/discarded/` へ退避してから処理する。 |
| 6 | **`renaming` 中の未同期 IME 入力（`markPendingEdit`）と 4 秒定期控えタイマー**: `session.path` 変更時に `pendingEdit.path === from` が不一致で落ちる／定期控えが旧パス `from` へ孤立ファイルを書く。 | 行 #22・#24：`settling` で `session.path` 更新前に `syncPendingEdit(false)` を必須実行し、`isRenameBlocking` 中の定期控えは旧パス書込を抑止して `settling` へ委譲する。 |
| 7 | **`settling` 内の `clean` 実変更再読込中に削除・追記・IO 失敗が割り込む**: 既に `std::fs::rename` 成功済みのため `rename()` が例外を投げると `App.tsx` の一覧更新・metadata 追従が飛ばされタイトルが戻る。また読込中の削除や追記を無視すると `missing` 解除や `M'` 上書きが起きる。 | §2.2 項目 4・行 #38・#39：内部再読込でも `deleteEpoch`・`window`・`saveState === "clean" && !hasPendingEditFor` を反映直前に再検査し、非削除時の IO 失敗は `idle (conflict, incoming = null)` へ落として `return true` を返すことで I2 と `App.tsx` 契約を両立する。 |
| 8 | **大きな入力（数万字）での性能・自己 `Created(to)` 時の高速経路通過率**: 状態機械 `RenameFlow`・`RenamePathNotice` の操作は本文長に依存しない O(1)。正常な自己 Rename 高速経路（行 #28〜#30）では追加のディスク読取は 0 回、`relocate_recovery` は JSON 1 回の原子書込のみ。ただし実ファイル監視が自己 Rename で `Created(to)` を発火すると検証必須経路（追加 IO 1 回）を通る。PR 2（実装 PR）で数万字ドキュメントおよび `history.relocate`（最大 100 版）を含む `rename_document` 所要時間、ならびに自己 `Created(to)` 発火頻度・高速経路通過率の実測値を検証報告に含める。 | §2.2・§4.1 境界 2・§5（PR 2 で実測）。 |

#### 4.4 自己点検（保証範囲内で「M や外部版が失われる／誤遷移する行」= 0 件）

全 44 行を 1 行ずつ点検した結果:

- **画面の最新原稿 `M` / `M'`（クラッシュ時は永続化済み版）が失われる行: 0 件**
  - `flushing` で `recovered` の最新本文を `from` へ永続化し（#6、失敗時は中止 #7）、Rust `relocate_recovery` が `std::fs::rename` 直後に `to` へ原子的に付け替え、さらに `settling` が `syncPendingEdit(false)` と `writeSnapshot(to)` で途中編集 `M'` まで同期する（#21・#22・#29・#30・#36）。書込失敗時も旧控えを消さず再試行を予約する（#37）。
- **旧パス `Removed(from)` / `Changed(from)` / `Created(from)` による誤 `missing`・誤再読込・誤競合: 0 件**
  - `renaming` 中の `from` 通知はすべて `fromNotice` に吸収し（#13〜#16）、IPC 成功時は純粋 `Removed(from)` を破棄（#28〜#30）、変更・作成を含む場合のみ実盤 `to` を照合することで改名前変更（#32）と改名後別ファイル `X`（#31）を完全に分離する。
- **新パス `to` の実削除・実変更の取りこぼし、または IPC 失敗時の `from` 実削除・実変更の取りこぼし: 0 件**（前提: §4.1 境界 4 の `to.exists()`〜`std::fs::rename` 間における既存 TOCTOU 上書きは保証対象外）
  - `toNotice` は `fromNotice` と別スロットで保持し、IPC 成功時は `documentRevision(to)`＋統一 `deleteEpoch` 規則で実削除（#33）・遅延通知（#34）・実変更（#35）・大文字小文字／同名改名（#36）・照会中削除（#38）を確定する。IPC 失敗時は `ALREADY_EXISTS` / `INVALID_FILENAME` で `toNotice` を破棄し（#44）、非 `ALREADY_EXISTS`・非 `INVALID_FILENAME` 失敗または `fromNotice` あり時に `documentRevision(from)` で実在（#43）・実変更（#42）・実削除（#41）を確定する。さらに契約外の IPC 層異常（`failAfter`）で `from` が `NOT_FOUND` でも要求先 `to` が実在し、かつ `toNow.contentHash` が既知ディスク版（`session.revision?.contentHash` または `staleFor(session)?.contentHash`）と一致する場合に限り `to` への改名成功相当へ回復して `from` 控えを掃除する（#41）。`to` が不在・確認不能・既知版不一致の場合は `to`（ファイル本体も `to` 側 live 控えも）に一切触れず `from` を `missing` 確定とするため、外部作成ファイル `to` への誤付け替えや `to` 既存控えの上書きを起こさない（改名前外部変更 `B` の移動（#32）と契約外 `failAfter` が同時発生する二重異常でも、Editor＋`from` 控えに `A` / `M'`、ディスク `to` に `B` が無傷で残り消失 0 件）。

---

### 5. 実装 PR（PR 2/2）での検証計画

> **着手順序の前提**: 本 ADR の PR 2（実装）は、前提となる **#104 PR 2/2（ADR-041 の `deleteEpoch` 実装）** および **#138（PR #142 の `relocate_discarded` 実装）** のマージ後に着手する。

`docs/playbooks/data-safety-pr.md` の手順 3〜5 に従い、PR 2 では以下を実装・検証する。

1. **純粋状態機械の単体テスト（`src/domain/document/rename-flow.test.ts`）**:
   - `RenameFlow` の全遷移（`idle → flushing → renaming → settling → idle`）、`isRenameActive` / `isRenameBlocking` の区別（`flushing` は `saveChain` を止めない）、`RenamePathNotice` の全 7 状態 × 3 イベント遷移表（特に `changed_then_removed` と `removed_then_changed`）、`isSamePath`（Windows 大小文字・区切り差 vs POSIX 厳密一致）、`routeRenameNotice` の全経路。
2. **順序固定の回帰テスト（`src/services/document-service/document-service.test.ts`・`recovery.test.ts`）**:
   - **#139 ケース A**: `recovered`（通常および `stale`）の `rename()` 応答前に `handleExternalDelete(from)` が届いても `saveState === "recovered"`・`stale.path === to` を維持し、live 控えが `to` へ付け替えられ、再起動相当の新 `DocumentService.open(to)` で未保存原稿 M を復元できること。
   - **#139 ケース B**: `clean` からの `rename()` 応答前に `edit(M')`（および `markPendingEdit`）と `handleExternalDelete(from)` が届いても、`to` が `dirty` のまま `save()` で `to` へ `M'` を保存できること（`missing` で固まらない）。
   - **旧パス `Changed(from)` / `Created(from)` 2 経路**: (a) 改名後に別ファイル `X` が `from` へ作られても `to` に誤適用されないこと、(b) 改名前に `from` が `B` へ変更されそのまま `to` へ移った場合は `to` で `B` を検出すること。
   - **新パス `to` の監視競合**: `rename()` 応答前に `Removed(to)`（実削除 vs 改名前遅延通知）・`Changed(to, C)`・`Created(to)` が届いたとき、実削除は `missing`、実変更は再読込／`conflict`、遅延通知・自己 `Created(to)` は正常維持になること。
   - **IPC 失敗時・契約外 `failAfter` 防御**: `NOT_FOUND`・`ALREADY_EXISTS`・`INVALID_FILENAME`・`IO_ERROR`・`failAfter` 模擬それぞれに対し、① `from`・`to` ともに `NOT_FOUND`（または `ALREADY_EXISTS`＋`Removed(from)` で `from` 欠落）なら `missing`（`deleteEpoch` 更新・保存 0 回）、②a 非 `ALREADY_EXISTS`・非 `INVALID_FILENAME` 失敗で `from` が `NOT_FOUND` かつ `to` が実在し **`toNow.contentHash` が既知ディスク版（`session.revision` または `staleFor(session)`）と一致**する `failAfter` 時は改名成功相当へ回復し `to` へ最新 `M'` の live 控えを書き込んだ後に `from` 控えを掃除して控え分裂・誤 `missing` を防ぐこと、②b 同じ失敗で `to` が実在しても **`toNow.contentHash` が既知ディスク版と不一致**（`from` 外部削除＋外部新規作成 `to`、または二重異常）のときは `to` へ付け替えず（`to` 本体・`to` 側 live 控えとも一切触れず）`from` を `missing`（`writeLatest(from)`・元エラー再送出）とすること、③ `from` 実在かつ外部変更 `B` なら再読込／`conflict`、④ `ALREADY_EXISTS`＋`toNotice` のみなら `from` に誤適用されないこと。
   - **ライフサイクル重なり**: `renaming` 中の `acceptRecovered()`・`discardRecovered()`・`reloadFromDisk()`（`isRenameBlocking` 中の UI ボタン抑止および完了後の新 `session` 判定で明示操作が無言消滅しないこと）・`flush()`・`open(other)`・`close()`・`close(discard)`・重複 `rename()`・`SaveFlow = settled` からの `rename()`・4 秒定期控えタイマー発火・Windows 大文字小文字のみ改名（`note.md → Note.md`）および同名改名（通知なしでも `documentRevision(to_res)` が走ること）。
   - **実測確認（所要時間・抑止窓・高速経路通過率）**: 数万字の `recovered` / `dirty` 原稿での Rename 応答〜確定の処理時間、`history.relocate`（最大 100 版）を含む `rename_document` 所要時間（`renaming` 中の 4 秒定期控えタイマー抑止窓の長さ）、および実ファイル監視が自己 Rename で `Created(to)` を発火する頻度と高速経路（追加 IO 0 回）の通過率を実測し、PR 2 本文へ記録する。
3. **モデル検査の拡張（`src/services/document-service/save-flow-model.test.ts`、G-063）**:
   - `APIS` に `"renameDocument"`、`OPS` に `"rename"` を組み込み、`renameDocument` の前後フック（`Removed(from)` / `Changed(from)` / `Removed(to)` / `Changed(to)` / `edit` / `close` / `openOther` / `failBefore` / `failAfter`）と陽性対照（旧実装でケース A・B が確実に検出されること）を追加し、**ADR-041（§1 / §5）で定義・参照されている不変条件 I1〜I8（G-063 モデル検査 `save-flow-model.test.ts:33-49`）** を検証する。
4. **Rust 単体テスト＋実アプリ E2E（`src-tauri/`・`e2e-native/`）**:
   - `src-tauri/src/settings/mod.rs`・`src-tauri/src/commands/document.rs`: `relocate_recovery` の正常移動、`to` 既存孤立控えの `discarded/` 退避、書込失敗時の旧控え非削除かつ `rename_document` が `std::fs::rename` 成功後に `Err` を返さず `Ok(RenameResult)` を返す不変契約の確認、Windows 大文字小文字のみ改名でのハッシュ鍵付け替え、および `rename_document` 統合テスト（`history.relocate` 最大 100 版を含む所要時間計測を併記）。
   - `e2e-native/`（CI 実行。ローカルでは G-027 により実行しない）: `recovered` 状態での Rename 後に再起動して新パスから未保存原稿 M が復元される通し確認。
5. **仕様・台帳の同期（PR 2 で実施）**:
   - 実装完了に合わせて本 ADR の Status を `Accepted` へ更新し、`.specs/domain/file-lifecycle.md`・`.specs/quality/guards.md`（G-020 / G-063）を同期する。
