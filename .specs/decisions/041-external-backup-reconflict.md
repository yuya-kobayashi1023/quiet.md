# ADR-041 — 外部版の退避中の再競合を状態機械で識別し、最新の外部版を再確認できるようにする（#104 設計）

Status: Proposed（PR 1/2: 状態遷移表・不変条件・保証範囲・#104/#105 境界の設計。実装は PR 2）

## 背景

PR #96（ADR-039）の独立レビュー指摘 #2（Issue #104）で、古い控え由来の競合（`stale`）で「自分の変更を残す」（`keepMine`）を選んだとき、次の経路に穴があることが分かった。

1. `keepMine()` の `native.documentRevision(path)` と `native.backupExternalRevision(path, B)` のあいだに外部変更（`B → C`）が起きると、Rust の `backup_external_revision` は `NativeError("CONFLICT")` を返す（`src-tauri/src/settings/mod.rs:207-211`）。
2. しかし現行の `DocumentService.keepMine()`（`src/services/document-service/index.ts:1174-1187`）は `backupExternalRevision` のすべての失敗を `.then(() => true, () => false)` で単一の `false` に潰しているため、監視通知が遅れると:
   - 再競合（`CONFLICT`）が一般の退避失敗メッセージ（`NOT_KEPT_MESSAGE`:「ファイルの今の内容を退避できないため、上書きしませんでした。」）として表示される。
   - `incoming` が古い `B` のまま更新されないため、比べる画面（`decideConflict(B, "mine")`）でも `outcome: "changed"` と判定されず、最新外部版 `C` で差分を作り直さずに閉じてしまう。
   - 外部削除（`NOT_FOUND`）が退避直前に起きた場合も `NOT_KEPT_MESSAGE` へ誤分類され、`missing` に遷移しない。
3. 根本原因は、`keepMine()` の事前照合（`documentRevision`）と外部版退避（`backupExternalRevision`）が `SaveFlow`（`src/domain/document/save-flow.ts`）と `saveChain` の**外**に置かれており、受付時の対象版 `B` の固定・通知の取りこぼし防止（`noteNotice` / `takeNotice`）・失敗時の最新盤再照会（`failed`）の仕組みを使っていないことにある（`docs/knowledge/independent-review-rounds-data-loss.md`）。

本 ADR は `docs/playbooks/data-safety-pr.md` に従い、実装（PR 2）の前に以下を確定する。

- 1 行の不変条件
- 既存の `SaveFlow` を拡張した単一の状態機械（新しい真偽値フラグを足さない）
- 触る全状態・全出来事の状態遷移表と「0 件損失」自己点検
- クラッシュ・置換時の保証範囲（永続化済み境界・原子性境界・中間クラッシュ点）
- Issue #104 と Issue #105 の明確な実装境界

---

## 決定

### 1. 不変条件（1 行）

> **`SaveFlow` が受付時に固定した確認済み外部版 `B` の照合・前回未表示本文の退避・外部版退避を完了して原本保存の送信へ進むまで原本を上書きせず、基準版 `A` と永続化済み live 控えを壊さず、途中で `B` との不一致・削除・確認不能・送信前追記が起きたら必ず最新状態（再競合 `C`／未確認 `null`／欠落 `missing`）へ戻して未確認の外部版を上書きしない。**

- 新しい真偽値フラグ（`backingUp`、`reconflicted`、`inFlight` 等）は追加しない。
- `src/domain/document/save-flow.ts` の `SaveFlow` を単一の正本として拡張し、`DocumentService.keepMine()` の事前照合・退避・再照会を `saveChain` 上で直列実行する。
- ロック順序は既存の **`saveChain → queueRecovery`** を厳守する（`queueRecovery` の中から `saveChain` を待たない）。`keepMine()` 自体は `saveChain` 上で動くため、退避後に同じ `saveChain` 内で `enqueueSave()` を再帰呼び出しせず、同一タスクのまま `preparing → writing → verifying → settled` へ進む。`setAside()` の決着待ち（`while (isUnsettled(this.flow)) await this.saveChain`）は現行（`index.ts:540-541`）どおり `queueRecovery` の外に保つ。
- 常設 UI・設定項目は増やさない（`principles.md` §11 (a)(b)(c)、`AGENTS.md` §4）。再競合時は既存の競合バナー（`CONFLICT_CHANGED_MESSAGE`:「ファイルが外で再び変更されました。もう一度選んでください。」）と既存の「差分を見る」／比べる画面の再生成で表現する。

---

### 2. 状態機械の拡張（`src/domain/document/save-flow.ts`）

現行の `SaveFlow`（`idle → preparing → writing → verifying → settled → idle` および `failed → idle`）の前段に、競合解消の照合・退避・再照会の 3 状態を加える。

```text
  idle（未決着前に unseen を keepUnseen で退避）
    │
    │ beginCheck（受付スナップショット一致）
    ▼
  checking ──(stale あり & B 一致)──▶ backing_up ──(退避成功 & 不一致なし & 保留 B 検証済)──▶ preparing ──▶ writing ──▶ verifying ──▶ settled ──▶ idle
    │  │                                │  │    │                                                │             │           ▲  │
    │  │ (stale なし & B 一致)──────────┼──┼────┼───────────────────────────────────────────────▶┘             │           └──┘ (notice 残れば再照合)
    │  │                                │  │    │                                                │             ▼
    │  │ (mismatch 観測)                │  │    │ (CONFLICT / mismatch 観測 /                    │ abort      failed ──(収束再照会)──▶ idle
    │  ▼                                │  │    │  重複 B 検証で不一致)                           ▼ (edit /
    │ rechecking ◀──────────────────────┼──┼────┘                                               idle external)
    │  │ (書込不可・収束再照会のみ)       │  │
    │  ▼                                ▼  ▼
    └▶ idle ◀──────────────────────────┘  idle
       (target=null 確認 / NOT_FOUND /     (NOT_FOUND / IO失敗 / 送信前 edit /
        IO失敗 / 送信前 edit / 収束不能)    重複 B 検証で確認不能)
```

各状態の性質（`SaveFlow` 内で 1 か所に集約する）:

| `SaveFlow.phase` | `isNoting`（通知を `flow` に記録） | `isUnsettled`（`canLeave = false`・`setAside` が決着待ち） | 原本書込へ進めるか | `session.saveState` | 役割 |
|---|---|---|---|---|---|
| `idle` | `false` | `false` | — | `conflict` 等 | 待機中。**`keepUnseen()` は未決着に入る前の `idle` で実行する** |
| `checking` | `true` | `true` | 可（条件一致時のみ） | `conflict` 維持 | 受付時に固定した `target = B` を `documentRevision(path)` で事前照合（`target = null` は現在盤の確認提示のみで終了） |
| `backing_up` | `true` | `true` | 可（退避成功＋不一致なし＋保留 `B` 検証済のみ） | `conflict` 維持 | stale 競合時のみ `queueRecovery(() => backupExternalRevision(path, B))` を実行（live 控えには触れない: ADR-039 / ADR-040）。退避成功後に純粋な `B` 重複通知のみ保留されている場合の有界再照合も **未決着のまま** この状態で行う |
| `rechecking` | `true` | `false` | **不可（必ず書かずに終える）** | `conflict` 維持 | 退避 `CONFLICT`・`mismatch` 観測・重複 `B` 検証での不一致を受け、原本へ書かずに最新外部版を収束再照会する専用状態 |
| `preparing` | `true` | `true` | 可（送信前検査通過時のみ） | `saving` | `prepareSnapshot()` のみ実行（`keepUnseen()` は実施済み）。競合解消（`resolves != null`）は `sendWrite` 直前に `syncPendingEdit` で追記 `M → M'` が入っていれば送信せず中止する |
| `writing` | `true` | `true` | 送信中 | `saving` | `saveDocument({ expectedRevision: B, keepExternal: true })`（既存） |
| `verifying` | `true` | `true` | 送信済み | `saving` | 書込後に届いた通知があれば `checkDisk` で再照合（既存） |
| `failed` | `true` | `false` | 不可 | `saving` → `conflict` / `missing` | 書込失敗後の最新盤収束再照会（一般 IO エラー時も `B` と断定せず再照会する） |
| `settled` | `false` | `false` | 完了済み | 決着後の状態 | session・Editor へ同期反映済み、live 控えの片付け中（既存） |

設計上の要点（独立レビュー指摘 1〜4 への対応を含む）:

1. **受付時の対象固定と重複押下の合流・失効（指摘 #1）**:
   - バナーの「自分の変更を残す」（`App.tsx:1209` の引数なし `keepMine()`）であっても、**受付時点（`saveChain` 投入前の同期区間）** で次の受付スナップショットを固定する:
     `{ path, loadId, session, conflictEpoch, target: expected ?? incoming?.revision ?? null }`。
     - `conflictEpoch` は `DocumentService` の単調増加カウンタ（既存の `loads` / `ops` / `compareSeq` と同じ世代番号。真偽値フラグではない）で、`incoming` や競合状態の更新・文書切替・再読込・閉じる操作のたびに進める。
   - **進行中の二重押下**: 受付時点で `this.flow.phase !== "idle"` なら新しい操作をキューへ積まない。進行中操作の `(path, loadId, session, conflictEpoch, target)` と一致する二重押下は進行中操作の完了へ**合流**（退避 0 回・保存 0 回で同じ結果を返す）し、一致しない呼び出し（`rechecking` 中や世代がずれた呼び出し等）は**即時失効**させる。
   - **実行開始時の再検証**: `saveChain` で順番が来た直後（および `renaming` 待ち・`keepUnseen()` 完了後）に、固定した `(path, loadId, session, conflictEpoch, target)` が現在状態と完全一致することを再検証する。1 回目の退避 `CONFLICT` で `incoming = C`・`conflictEpoch` 更新済みになっていれば、仮に後続タスクがあっても即座に**失効**し、利用者が `C` を確認して選び直すまで退避 0 回・保存 0 回を保証する。
   - **`target === null` の扱い**: 受付時点で確認済み外部版が無い（`incoming === null`）場合は、`checking` で最新外部版を読んで `incoming` に提示するだけに留め、同じクリック内で退避・保存へ進まない。

2. **前回未表示本文（`unseen`）の退避順序とデッドロック防止（指摘 #3）**:
   - 既存の `keepUnseen()`（`index.ts:444-455`）は `isUnsettled(this.flow)` が `true` だと退避せず `true` を返すため、`checking` / `backing_up` / `preparing` に入ってから呼ぶと不変条件 I7 を破る。
   - 現行の `enqueueSave`（`index.ts:770-789`）と同じく、**`this.flow` が `idle`（`isUnsettled === false`）のまま、`checking` へ遷移する前**に `await this.queueRecovery(() => this.keepUnseen())` を必須実行する。
   - 失敗時は `idle (conflict)` のまま `NOT_KEPT_MESSAGE` を表示し、`this.unseen` をメモリに保持して次周期で再試行する（外部版退避 0 回・原本保存 0 回）。成功後は受付スナップショットを再検証してから `checking` へ進む。

3. **観測済み不一致の非消去・収束再照会・再開可能経路と `rechecking` の分離（指摘 #2）**:
   - **不一致の非消去**: 現行 `noteNotice`（`save-flow.ts:158-161`）は最後の 1 件で `flow.notice` を上書きするため、`C` を観測したあとに遅延した `B` 通知が届くと不一致が消える。拡張後の `SaveFlow`（`checking` / `backing_up` / `rechecking`）は最新の保留通知 `notice: DiskRevision | null` とは別に、**`target = B` との不一致を 1 度でも観測したことを記録する `mismatch: DiskRevision | null`**（`!sameRevision(revision, B)` で記録し、後続の `B` 通知では決して消さない）を持つ。
   - **3 経路の明確な分離**:
     1. 退避が `CONFLICT` を返した場合 → **`rechecking`** へ遷移（書込不可。仮にその後ディスクが `B` へ戻っても保存へ戻らない）。
     2. 照合中・退避中に `mismatch`（`C` または更新時刻等の異なる `B'`）を観測した場合 → 後続で `B` と全属性一致する通知が届いても `mismatch` は消えず、**`rechecking`** へ遷移（書込不可）。
     3. 退避が成功し `mismatch === null` で、かつ純粋な `B` の重複通知（`sameRevision(notice, B)`）だけが保留されている場合 → **`backing_up`（`isUnsettled = true` の未決着のまま）** で有界再照合（最大 `MAX_RECHECK = 3` 回）を行う。`sameRevision(now, B)` かつ保留通知・不一致なしで確定したときだけ `preparing` へ進む。不一致（`!sameRevision(now, B)` または `mismatch` 観測）なら `rechecking` へ、読取失敗・上限未収束なら確認不能として書かずに `idle (conflict)`（`incoming = null`、`CONFLICT_CHANGED_MESSAGE`、`outcome: "changed"`）へ遷移する。
   - **`rechecking` は必ず書かずに終える（`isUnsettled = false`）**: `rechecking` から `preparing` / `writing` へは構造上遷移しない。これにより `isUnsettled = false` のあいだに `setAside`（破棄して閉じる／再読込）が始まっても、`rechecking` が原本を上書きする競合は起きない。
     - `setAside` が先に確定（`finishClose` / `finishReload`）すれば、`rechecking` 完了時に `sessionFor(key)` が不一致となり古い競合を復活させない。
     - `rechecking` が `setAside` の `commit` 前に完了して `session`（`incoming = C`）を更新すれば、`setAside` の `unchanged()` が `false` を返して破棄・再読込を中止し、`finally` の `writeLatest` で live 控えを復元する（旧 `B` への破棄・再読込を `C` へ誤適用しない）。
   - **収束再照会規則（遅延 `B` 通知による巻き戻し防止）**: 従来の `takeNotice ?? read ?? priorNotice` は、`documentRevision` が `C` を読んだ直前に遅延した `B` 通知が届くと `C` を `B` へ巻き戻す欠陥があった。これを廃止し、`rechecking`（および `failed`）では次の規則を採る:
     1. `takeNotice` で保留通知を取り出してから `documentRevision(path)` を呼ぶ（最大 `MAX_RECHECK = 3` 回）。
     2. `NOT_FOUND` なら `idle (missing)`（`incoming = null`）。
     3. 読取成功 `now` のあと、読取中に届いた新通知 `pending = takeNotice` を確認する。`pending == null` または `sameRevision(pending, now)` なら `now` で確定採用する。**`!sameRevision(pending, now)`（通知が読取と食い違う）なら再照会を繰り返す**（遅延 `B` なら次読取で `C` に収束、新版 `D` なら `D` に収束）。
     4. 読取エラー（IO / 権限等）または上限回数で収束しない場合は**確認不能**とし、古い `incoming = B` や未確認の通知を採用せず **`incoming = null`** へクリアして `CONFLICT_CHANGED_MESSAGE`、`outcome: "changed"` を返す（書込 0 回）。
     5. 結果反映時に `current.saveState === "missing"`（照会中に外部削除通知が先着）なら `missing` を維持し、古い読取結果で `conflict` へ戻さない。照会中に追記 `M → M'` が入っていれば `...current` で `M'` を保持する。
   - **明示的な結果返却**: `keepMine(expected?)` は内部遷移結果として `"resolved" | "changed" | "unresolved"` を返す。これにより、`CONFLICT` や `mismatch` 後に内容ハッシュが偶然 `B` と同じ `B'`／`B` へ戻った場合でも、`decideConflict(B, "mine")` が確実に `outcome: "changed"` を返して比べる画面を再確認させる。

4. **送信前追記と送信後追記の分離（#104 / #105 境界）**:
   - **送信前（`checking` / `backing_up` / `preparing` の `sendWrite` 直前まで）**: 競合解消（`resolves != null`）では `sendWrite` 直前に `syncPendingEdit(false)` を呼び、固定した `shown`（`M`）から本文が変わっていれば（`M → M'`）**送信せず `aborted_by_edit` で中止**する（`idle (conflict)`、原本未書込、`M'` を Editor に保持し `writeLatest` を実行）。通常保存（`resolves == null`）の `preparing` は現行どおり送信を継続し追記分を送信後 `dirty` で残す。
   - **送信後（`writing` / `verifying`）**: `saveDocument(M)` は送信済みのため中止できない。`settleWrite` により、通常 `keepMine`（`composed: false`）は `M'` を `dirty` で残し、部分決定（`composed: true`）は `why = "edited"` 競合として未表示 `M` を `unseen` 経由で `recovery/discarded/` へ退避する。

5. **書込失敗時（`writing → failed`）の置換結果不明の扱い（指摘 #4）**:
   - `EXTERNAL_NOT_KEPT` / `EXTERNAL_TOO_LARGE` は `keep_external_before_overwrite`（`commands/document.rs:62-69`）で失敗しているため原本未置換が確定している。
   - これに対し一般 IO / 権限エラーは、`write_atomic_checked` の `rename` 成功後に `std::fs::metadata` が失敗した場合にも返る（`atomic.rs:85-98`、`file-lifecycle.md:104`）。したがって **`failed` では一般 IO エラーから原本未変更・`B` 残存を断定せず、必ず `documentRevision` で収束再照会**し、実ディスクの版（`now`、確認不能時は `null`、削除時は `missing`）を反映する。

---

### 3. 状態遷移表（全 50 行）

記号の定義:

- **`M`**: 受付時点で画面に出ていた原稿（`session.text`。受付前の未同期 IME 入力は `syncPendingEdit` で取り込む。途中の追加入力後は **`M'`**）
- **`A`**: `M` の基準版（`session.revision`。古い控えでは原本より古い `base` で、保存成功まで変えない）
- **`B`**: 受付時に固定した確認済み外部版（バナーは受付時の `incoming.revision`、比べる画面は `expected = B`）
- **`C` / `D`**: `B` のあとにエディタ外でディスクに書かれた新しい外部版（通知あり・遅延／通知なしを含む）
- **`B'`**: `B → C → B'` のように内容ハッシュが `B` と同じで更新時刻等が異なる再変更版

| # | 状態 | 来る出来事 | 次の状態 | 画面の原稿 M と外部版がどこに残るか（永続化境界を含む） |
|---|---|---|---|---|
| 1 | `idle (conflict)` | バナー「自分の変更を残す」または「もう一度試す」（`keepMine()`、受付時 `incoming = B`） | 受付スナップショット `(path, loadId, session, conflictEpoch, target = B)` を固定して `saveChain` 投入。`unseen` 無し → `checking` | **M**: Editor ＋ live 控え（永続化済み分、`base = A`）。**外部版**: ディスクに `B`（未変更） |
| 2 | `idle (conflict)` | バナー「自分の変更を残す」（`keepMine()`、受付時 `incoming = null`＝未確認） | `(target = null)` を固定して `saveChain` 投入 → `checking`（現在盤の確認提示のみ。同一操作では退避・書込へ進まない） | **M**: Editor ＋ live 控え（`base = A`）。**外部版**: ディスクの最新外部版（未変更） |
| 3 | `idle (conflict)` | `saveChain` 開始時（未決着に入る前の `idle`）：前回未表示本文 `unseen` の `keepUnseen()` が失敗 | `idle (conflict)`（`checking` へ進まず外部版退避 0 回・原本保存 0 回、`NOT_KEPT_MESSAGE`、I7 保持） | **M**: Editor ＋ live 控え（`base = A`）。**未表示本文**: メモリ `unseen` に保持し次周期で再試行。**外部版**: ディスクに `B`（未変更） |
| 4 | `idle (conflict)` | `saveChain` 開始時（または `keepUnseen()` 完了後）：待機中に `session` / `loadId` / `conflictEpoch` / `incoming` が受付スナップショットと不一致 | `idle` のまま**即時失効**（退避 0 回・保存 0 回。`incoming` が `C` に進んでいれば `outcome: "changed"`） | **M**: Editor ＋ live 控え（`base = A`）。**外部版**: ディスクの最新 `C`（再選択まで上書き不可） |
| 5 | `idle (conflict)` | 「差分を見る」（`openConflictCompare`） | `idle (conflict)`（`compare.view` 表示・Editor 読取専用。開く前に `writeLatest` で即時控え化） | **M**: Editor ＋ live 控え（`base = A`）＋比べる画面の `mine`。**外部版**: ディスクに `B` ＋比べる画面の `theirs` |
| 6 | `idle (conflict)` | 比べる画面「すべて自分の版」／全塊自分確定（`decideConflict(B, "mine")`）で受付時に既に `incoming ≠ B`（`C` に更新済み） | `idle (conflict)`（キュー投入せず退避・書込 0 回、`outcome: "changed"` → 比べる画面を `C` で再生成） | **M**: Editor ＋ live 控え（`base = A`）。**外部版**: ディスクに `C`（`incoming = C`） |
| 7 | `idle (conflict)` | 比べる画面「すべて自分の版」／全塊自分確定（`decideConflict(B, "mine")`）で受付時 `incoming === B` | `(target = B)` を固定して `saveChain` 投入 →（`idle` で `keepUnseen()` 完了＋再検証後）`checking` | **M**: Editor ＋ live 控え（`base = A`）。**外部版**: ディスクに `B`（未変更） |
| 8 | `idle (conflict)` | ディスクから再読込（`reloadFromDisk`）／比べる画面「すべて外部の版」（`decideConflict(B, "theirs")`） | `idle (clean)`（`expected = B` で読込結果が `C ≠ B` なら `idle (conflict)` のまま `C` で再生成） | **M**: 解決時は `recovery/discarded/` へ退避済み（未解決時は Editor ＋ live 控え）。**外部版**: ディスク＋Editor に `B`（再変更時はディスクに `C`） |
| 9 | `idle (conflict)` | 閉じる（通常 `close()`）／文書切替（`open(other)`）／改名（`rename()`） | `idle (conflict)`（`canLeave = false` のため離脱を拒否し、終了確認モーダルへ委ねる） | **M**: Editor ＋ live 控え（`base = A`）。**外部版**: ディスクに `B`（未変更） |
| 10 | `idle (conflict)` | 破棄して閉じる（`close(discard)`） | `idle (closed)`（`setAside` で `keepUnseen()`＋`M` の `discarded/` 退避後に閉じる。退避失敗・確認中追記時は `idle (conflict)`） | **M**: `recovery/discarded/`（中止時は Editor ＋ live 控え）。**外部版**: ディスクに `B`（未変更） |
| 11 | `idle (conflict)` | IME 変換／本文入力（`edit` / `markPendingEdit`） | `idle (conflict)`（`M → M'`。`conflict` 維持、autosave 抑止、4 秒周期の live 控え予約） | **M'**: Editor（メモリ）に最新 `M'`、live 控えは予約後に永続化（書込完了前のクラッシュ復旧は直近永続化済みの `M` まで、`base = A`）。**外部版**: ディスクに `B`（未変更） |
| 12 | `idle (conflict)` | 外部変更通知 `C`（watcher）／外部削除通知（watcher） | 変更時は `idle (conflict)`（`incoming = C`、`conflictEpoch` 更新）／削除時は `idle (missing)`（`incoming = null`、autosave 抑止） | **M**: Editor ＋ live 控え（`base = A`）。**外部版**: 変更時はディスクに `C`／削除時はエディタ外で削除済み（Quiet は原本未変更） |
| 13 | `checking` | `target = B` で `documentRevision` が `B` と一致（`stale` あり、通知・不一致・編集・削除なし） | `backing_up`（`backupExternalRevision(path, B)` を開始） | **M**: Editor ＋ live 控え（`base = A`）。**外部版**: ディスクに `B`（未変更） |
| 14 | `checking` | `target = B` で `documentRevision` が `B` と一致（`stale` なし、通知・不一致・編集・削除なし） | `preparing`（`backupExternalRevision` を経ず同一 `saveChain` 内で `performSave(B, keepExternal: true)` へ） | **M**: Editor ＋ live 控え（`base = A`）。**外部版**: ディスクに `B`（未変更） |
| 15 | `checking` | `target = B` で `documentRevision` が `B` と一致したが、照合中に純粋な `B` 重複通知（`sameRevision(notice, B)` かつ `mismatch === null`）が届いた | `checking`（`isUnsettled = true` のまま）で有界再照合（最大 3 回）。`sameRevision(now, B)` かつ保留通知なしで確定すれば `backing_up`／`preparing` へ。不一致なら `rechecking`、読取失敗／未収束なら書かずに `idle (conflict)`（`incoming = null`、`outcome: "changed"`） | **M**: Editor ＋ live 控え（`base = A`）。**外部版**: ディスクに `B`（または最新外部版。確認不能時は未上書き） |
| 16 | `checking` | `target = null` で現在版 `C` を読んだ、または `target = B` で `C ≠ B`（`B'` 含む）を読んだ（監視通知遅延を含む） | 保留通知と食い違いがあれば `rechecking` 経由で収束させ、`idle (conflict)`（`incoming`・`conflictEpoch` 更新、確認／再競合メッセージ、`outcome: "changed"`。同一操作では書込しない） | **M**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版**: ディスクに `C`（未上書き、差分確認・再選択可） |
| 17 | `checking` | `documentRevision` が `NOT_FOUND` を返す（または照合中に外部削除通知が届く） | `idle (missing)`（`saveState = "missing"`、`incoming = null`、`conflictEpoch` 更新、原本未書込） | **M**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版**: エディタ外で削除済み |
| 18 | `checking` | `documentRevision` が IO / 権限エラー等で失敗（確認不能） | `idle (conflict)`（上書きせず競合維持、確認不能メッセージ表示、`outcome: "unresolved"`） | **M**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版**: ディスクの最新外部版（Quiet は未上書き） |
| 19 | `checking` | 照合中に `mismatch`（`C` または `B'`、`!sameRevision(notice, B)`）が届く（後続で遅延 `B` 通知が届いた場合も含む） | `checking` 継続（`noteNotice` が `mismatch` に記録し後続 `B` 通知でも消さない）→ 応答後に書込へ進まず **`rechecking`** へ遷移 | **M**: Editor ＋ live 控え（`base = A`）。**外部版**: ディスクに最新外部版（原本未上書き） |
| 20 | `checking` | 照合中に IME 入力／本文編集（`M → M'`）が入る【**送信前・#105 境界**】 | `idle (conflict)`（`syncPendingEdit` で `M'` 同期、`aborted_by_edit` で保存中止、原本未書込。**#104**: 0 損失保持 / **#105**: 中止通知と再試行案内） | **M'**: Editor（メモリ）に最新 `M'` ＋ `writeLatest`（完了前クラッシュ復旧は直近永続化済みの `M` まで、`base = A`）。**外部版**: ディスクに `B`（未変更） |
| 21 | `checking` | 照合中に二重クリック（`keepMine` 再押下） | 同一 `(path, loadId, session, conflictEpoch, target)` なら進行中操作へ**合流**（新規退避・保存 0 回）、異なれば**即時失効** | **M**: Editor ＋ live 控え（`base = A`）。**外部版**: ディスクに `B`（未変更） |
| 22 | `checking` | 照合中に閉じる／破棄して閉じる（`close(discard)`）／再読込（`reloadFromDisk`）／文書切替 | `checking` 継続（`isUnsettled = true` のため `setAside` は `queueRecovery` の外で決着を待機し、決着後の最新 `session` で `unchanged()` 再判定） | **M**: Editor ＋ live 控え（`base = A`）。**外部版**: ディスクに `B`（未変更） |
| 23 | `backing_up` | 退避成功（`notice === null` かつ `mismatch === null`、編集・削除なし） | `preparing`（同一 `saveChain` 内で `B` を `expectedRevision` として `performSave(keepExternal: true)` へ） | **M**: Editor ＋ live 控え（`base = A`、live には触れない）。**外部版 `B`**: ディスク ＋ `recovery/discarded/` |
| 24 | `backing_up` | 退避成功後、`mismatch === null` かつ純粋な `B` 重複通知（`sameRevision(notice, B)`）のみ保留されている | **`backing_up`（未決着 `isUnsettled = true` のまま）** で有界再照合（最大 3 回）。`sameRevision(now, B)` かつ保留通知・不一致なしで確定すれば `preparing` へ。不一致なら **`rechecking`**、`NOT_FOUND` は `idle (missing)`、読取失敗／未収束は書かずに `idle (conflict)`（`incoming = null`、`outcome: "changed"`） | **M**: Editor ＋ live 控え（`base = A`）。**外部版**: ディスクに `B`（または最新外部版）＋ `recovery/discarded/` に `B`（未決着のため `setAside` と競合しない） |
| 25 | `backing_up` | 退避直前・退避中に外部版が `B → C` へ更新され `CONFLICT` が返る（**#104 主経路・監視通知遅延**） | **`rechecking`**（一般退避失敗に潰さず書込不可の再照会へ遷移。仮にその後ディスクが `B` に戻っても保存へ戻らない） | **M**: Editor ＋ live 控え（`base = A`）。**外部版 `C`**: ディスクに `C`（原本未上書き） |
| 26 | `backing_up` | 退避中に `mismatch`（`C` または `B'`、`!sameRevision(notice, B)`）を観測する（退避の成否を問わず、後続で遅延 `B` 通知が届いても `mismatch` は消さない） | **`rechecking`**（書込へ進まず最新ディスク版を収束再照会） | **M**: Editor ＋ live 控え（`base = A`）。**外部版**: ディスクに最新外部版（退避が先に済んでいれば `B` も `recovery/discarded/` に残る） |
| 27 | `backing_up` | 退避直前・退避中に外部削除され `NOT_FOUND` が返る（または外部削除通知が届く） | `idle (missing)`（`NOT_KEPT_MESSAGE` へ誤分類せず `missing` へ遷移、`incoming = null`、`conflictEpoch` 更新、原本未書込） | **M**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版**: エディタ外で削除済み（退避が先に済んでいれば `B` は `recovery/discarded/` にも残る） |
| 28 | `backing_up` | 退避が `CONFLICT` / `NOT_FOUND` 以外で失敗（`IO_ERROR` / `PERMISSION_DENIED` / `UNSUPPORTED_ENCODING` / `OUT_OF_SCOPE` 等、`mismatch === null`） | `idle (conflict)`（上書き中止、`incoming = B`・`stale`・`base = A` 維持、`NOT_KEPT_MESSAGE` 表示、`outcome: "unresolved"`） | **M**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版 `B`**: ディスクに `B`（原本未上書き） |
| 29 | `backing_up` | 退避中に IME 入力／本文編集（`M → M'`）が入る【**送信前・#105 境界**】 | `idle (conflict)`（`syncPendingEdit` で `M'` 同期、`aborted_by_edit` で保存中止、原本未書込。**#104**: 0 損失保持 / **#105**: 中止通知・再試行案内・同一版 `B` の重複退避抑止） | **M'**: Editor（メモリ）に最新 `M'` ＋ `writeLatest`（退避が `recoveryChain` 占有中に停止した場合のクラッシュ復旧は直近永続化済みの `M` まで、`base = A`）。**外部版 `B`**: ディスクに `B`（退避完了済みなら `recovery/discarded/` にも `B`） |
| 30 | `backing_up` | 退避中に二重クリック（`keepMine` 再押下） | 同一 `(path, loadId, session, conflictEpoch, target)` なら進行中操作へ**合流**（1 回目が `CONFLICT` → `C` でも 2 回目は `C` を上書きせず保存 0 回）、異なれば**即時失効** | **M**: Editor ＋ live 控え（`base = A`）。**外部版**: ディスクに `B`（または `C`、未上書き） |
| 31 | `backing_up` | 退避中に閉じる／破棄して閉じる（`close(discard)`）／再読込（`reloadFromDisk`）／差分確認 | `backing_up` 継続（`isUnsettled = true` のため `setAside` は `queueRecovery` の外で決着を待機し、決着後の最新 `session` で `unchanged()` 再判定） | **M**: Editor ＋ live 控え（`base = A`）。**外部版 `B`**: ディスクに `B` |
| 32 | `backing_up` | 退避中・退避直後にアプリがクラッシュ／強制終了する | プロセス停止（再起動時は `open()` が App Data の live 控えとディスク `B` / `C` を照合し `recovered (stale)` で開く） | **M（永続化済み）**: App Data の live 控え（`base = A`、退避は live に触れない。**※`recoveryChain` 占有中に未永続化だった追記 `M'` はクラッシュ復旧の保証外で `M` まで戻る**）。**外部版**: ディスクに `B` / `C`（完了済みなら `recovery/discarded/` にも `B`） |
| 33 | `rechecking` | `documentRevision` が `now`（`C`、`B'`、または `CONFLICT` / `mismatch` 後に戻った `B`）を返し、照会中の保留通知なし（または `sameRevision(pending, now)`） | `idle (conflict)`（`incoming = now`、`conflictEpoch` 更新、`CONFLICT_CHANGED_MESSAGE`、`stale`・`base = A` 維持、**保存へ戻らず** `outcome: "changed"` で比べる画面を `now` で再生成） | **M**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版**: ディスクに `now`（未上書き、差分確認・再選択可） |
| 34 | `rechecking` | `documentRevision` 照会中に保留通知 `pending` が届き、読取結果 `now` と食い違う（例: `now = C` に遅延 `B` 通知、または新版 `D` 通知） | **`rechecking` で再照会**（最大 3 回）。遅延 `B` なら `C` へ、新版 `D` なら `D` へ収束し `idle (conflict)`（`outcome: "changed"`）。古い通知で `C` を `B` へ巻き戻さない | **M**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版**: ディスクに最新 `C` / `D`（`incoming` は実ディスクと一致） |
| 35 | `rechecking` | `documentRevision` が IO / 権限エラー等で失敗、または再照会が上限回数（3 回）で収束しない（確認不能） | `idle (conflict)`（**古い `incoming = B` を残さず `incoming = null` へクリア**、`conflictEpoch` 更新、`CONFLICT_CHANGED_MESSAGE`、`outcome: "changed"`。次回選択時は確認のみ行い上書き不可） | **M**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版**: ディスクに最新外部版（Quiet は未上書き） |
| 36 | `rechecking` | `documentRevision` が `NOT_FOUND` を返す | `idle (missing)`（`saveState = "missing"`、`incoming = null`、`conflictEpoch` 更新、比べる画面は自動終了） | **M**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版**: エディタ外で削除済み |
| 37 | `rechecking` | 照会中に外部削除通知（`handleExternalDelete`）が先に届き `session.saveState === "missing"` になったあと、進行中の `documentRevision` 応答が返る | `idle (missing)` を維持（応答反映時に `current.saveState === "conflict"` を検査し、古い読取結果 `C` で `missing` を `conflict` へ戻さない） | **M**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版**: エディタ外で削除済み |
| 38 | `rechecking` | 照会中に IME 入力／本文編集（`M → M'`）が入り、その後 `documentRevision` 応答が返る | `idle (conflict)`（`...current` で `M'` を保持しつつ `incoming` と `CONFLICT_CHANGED_MESSAGE` を最新化、`base = A` 維持、旧 `M` で上書きしない） | **M'**: Editor（メモリ）に最新 `M'` ＋ `writeLatest`（完了前クラッシュ復旧は直近永続化済みの `M` まで）。**外部版**: ディスクに最新 `C` / `D` |
| 39 | `rechecking` | 照会中に破棄して閉じる（`close(discard)`）または再読込（`reloadFromDisk`）が **`rechecking` 完了前に確定（commit）** する | `idle (closed)` または `idle (clean)`（`loadId` 更新／`session = null` により `sessionFor(key)` 不一致となり古い競合を復活させない。書込不可のため原本も触らない） | **M**: `recovery/discarded/` へ退避済み。**外部版**: ディスクに最新外部版（再読込時は Editor にも反映） |
| 40 | `rechecking` | 照会中に `setAside`（破棄して閉じる／再読込）が始まり、`commit` 前に `rechecking` が完了して `session`（`incoming = C`）を更新する | `idle (conflict)`（`rechecking` は書込不可で `session` 参照を更新 → `setAside` の `unchanged()` が `false` となり破棄／再読込を中止、`finally` の `writeLatest` で live 控えを復元） | **M**: Editor ＋ live 控え（`writeLatest` 復元済み、`recovery/discarded/` にも写しあり）。**外部版**: ディスクに `C`（旧 `B` 前提の破棄・再読込を `C` へ誤適用しない） |
| 41 | `rechecking` | 照会中に二重クリック（`keepMine` 再押下） | `rechecking` 継続（`flow.phase !== "idle"` のため新規開始せず即時失効。退避 0 回・保存 0 回） | **M**: Editor ＋ live 控え（`base = A`）。**外部版**: ディスクに最新外部版（未上書き） |
| 42 | `preparing` | `prepareSnapshot` 待ち中に外部変更 `C` または外部削除通知が届く | `idle (conflict)` または `idle (missing)`（`sendWrite` 前に中止し原本未書込、`writeLatest` 実行） | **M**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版**: ディスクに `C`（削除時は外で削除済み。stale 時は `recovery/discarded/` に `B`） |
| 43 | `preparing` | `prepareSnapshot` 待ち中（`sendWrite` 直前まで）に IME 入力／本文編集（`M → M'`）が入る【**送信前・#105 境界**】 | 競合解消（`resolves != null`）は `sendWrite` 直前に `syncPendingEdit` で `M'` を同期し **`aborted_by_edit` で送信中止** → `idle (conflict)`（原本未書込、`base = A`、`incoming = B` 維持。**#104**: 0 損失 / **#105**: 中止通知・重複退避抑止）。※通常保存（`resolves == null`）は現行どおり送信し送信後に `dirty` で残す | **M'**: Editor（メモリ）に最新 `M'` ＋ `writeLatest`（完了前クラッシュ復旧は直近永続化済みの `M` まで、`base = A`）。**外部版 `B`**: ディスクに `B`（stale 時は `recovery/discarded/` にも `B`） |
| 44 | `writing` | `saveDocument(expected = B, keepExternal: true)` 成功（通知・追記なし） | `verifying` → `settled` → `idle (clean)`（`stale = null`、`revision = written`、`clearSaved` で live 控え削除） | **M**: ディスク ＋ Editor（保存済み）。**外部版 `B`**: 変更履歴 `history/` (`external`)（stale 時は `recovery/discarded/` にも `B`）。※最終照合〜`rename` 間の極小窓の外部変更は §4 の原子性境界により検出保証外 |
| 45 | `writing` | 退避完了後・最終照合前に外部版が `B → C` へ変わり、Rust が `CONFLICT` を返す（通知遅延含む） | `failed` → 収束再照会（遅延 `B` 通知で巻き戻さない）→ `idle (conflict)`（`incoming = C`、`conflictEpoch` 更新、`CONFLICT_CHANGED_MESSAGE`、`stale`・`base = A` 維持、`outcome: "changed"`） | **M**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版 `B`**: `recovery/discarded/`（stale 時）。**外部版 `C`**: ディスク（`incoming = C`） |
| 46 | `writing` | Rust が `EXTERNAL_NOT_KEPT` / `EXTERNAL_TOO_LARGE` を返す（`keep_external_before_overwrite` での失敗＝`write_atomic_checked` 未到達） | `failed` → `idle (conflict)`（原本未上書き確定。保留通知が無ければ `incoming = B`、通知があれば収束再照会で最新化、`notKept: "failed"` / `"too_large"` で競合維持） | **M**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版 `B`**: ディスク（stale 時は `recovery/discarded/` にも `B`） |
| 47 | `writing` | Rust が一般 IO / 権限エラー等を返す（**置換結果不明**: `rename` 前失敗と `rename` 成功後の `std::fs::metadata` 失敗 `atomic.rs:98` の両方あり得る） | `failed` → **`B` 残存と断定せず `documentRevision` で収束再照会** → `NOT_FOUND` は `idle (missing)`、読めたら `idle (conflict)`（`incoming = now`＝実ディスク版、`!sameRevision(now, B)` なら再競合文言）、読めなければ `idle (conflict)`（`incoming = null`、エラー文言）。`conflictEpoch` 更新、`save_error` へ落とさず競合維持 | **M**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版**: ディスクに実在する版（`rename` 未実行なら `B`、実行済みなら `M` または後続 `C`。`history/` (`external`) および stale 時 `recovery/discarded/` に `B`） |
| 48 | `writing` | 退避完了後・最終照合前に外部削除され、Rust が `NOT_FOUND` を返す | `failed` → `idle (missing)`（原本未作成、`incoming = null`、`conflictEpoch` 更新） | **M**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版 `B`**: `recovery/discarded/`（stale 時。原本は外で削除済み） |
| 49 | `writing` / `verifying` | **送信後**に追記（`M → M'`）・応答前の外部変更 `C`・確認不能・外部削除が重なる | `verifying` → `settled` → `idle (dirty / conflict / missing)`（`checkDisk`＋`settleWrite` に従い未確認のまま `clean` にしない。通常 `keepMine`（`composed: false`）の追記のみなら `M'` を `dirty` で残す。部分決定（`composed: true`）の追記は `why = "edited"` 競合とし未表示 `M` を `unseen` 経由で退避。`clearSaved` は `clean` 確定時のみ） | **最新原稿 `M'`**: Editor ＋ live 控え（`writeLatest`、完了前クラッシュ復旧は直近永続化分まで）。**書込済み旧 `M`**: 部分決定（`composed: true`）のみ `unseen` → `recovery/discarded/` 退避を保証（I7）。通常の「自分の版」（`composed: false`）で追記後に外で `C` になった場合、旧 `M` の `discarded/` 退避は保証しない（`history/` の `after_save` はベストエフォート）。**外部版 `B`**: `history/` (`external`)（stale 時は `recovery/discarded/` にも `B`）。**外部版 `C`**: ディスク |
| 50 | `writing` / `verifying` / `settled` | `saveDocument` 実行中〜`clearSaved` 完了前にアプリがクラッシュ／強制終了する | プロセス停止（中間点ごとのディスク状態は §4 に従い、再起動時の `open()` が `findRecovery`＋`stale` 照合で復元） | **M（永続化済み）**: `rename` 前は App Data の live 控え（`base = A`）、`rename` 後はディスクに完全な `M`（＋未削除なら live 控え。同内容なら起動時に自動掃除）。**外部版 `B`**: `rename` 前はディスク、`rename` 後は `history/` (`external`)（stale 時は `recovery/discarded/` にも `B`） |

---

### 4. クラッシュ・置換時の保証範囲と自己点検

#### 4.1 保証する範囲と保証しない範囲（境界）

1. **最新原稿の保持（メモリ）と永続化済み（クラッシュ復旧・I8）の区別**:
   - **プロセス生存中**: 最新の原稿 `M'` は常に Editor ＋ `session.text` に保持され、`syncPendingEdit` / `edit` が 4 秒周期の live 控え書込を予約し、競合・失敗・中止時は `writeLatest` が `recoveryChain` へ即時書込を投入する（失敗時は持続警告＋次周期へ再予約: `index.ts:309-311, 417-425, 709-726`）。
   - **クラッシュ／強制終了時（I8 の前提）**: 再起動時に復元が保証されるのは、**いちど App Data の live 控えへ `write_atomic` で永続化が完了した原稿**までである。`backupExternalRevision` 等が `recoveryChain` を占有しているあいだ、または 4 秒周期／`writeLatest` の完了前にプロセスが強制終了した場合、未永続化の追加入力 `M'` はクラッシュ復旧の保証外であり、再起動で戻るのは直近に live へ永続化された版 `M` までとなる。
2. **退避と原本置換の原子性境界（`file-lifecycle.md` §5、`atomic.rs:75-98`、`settings/mod.rs:204-223`）**:
   - **原子的に保証すること**:
     - 個別のファイル書込（原本の `write_atomic_checked`、退避の `write_snapshot_at` → `write_atomic`）は一時ファイル書込＋`sync_all`＋同一ディレクトリ内 `rename` で行い、途中まで書かれた破損ファイルを作らない。
     - 最後の照合の読取り開始前に完了していた外部の変更・削除に対しては、原本を置換・再作成せず `CONFLICT` / `NOT_FOUND` を返す。
     - 一時ファイルの作成・書込・同期・照合・`rename` の失敗時は原本を変更せず一時ファイルを削除する。
   - **保証しないこと**:
     - `backup_external_revision`（`recovery/discarded/` への退避）、`keep_external_before_overwrite`（`history/` への記録）、`write_atomic_checked`（原本置換）は多段階操作であり単一トランザクションではない。
     - **最終照合の読取りから `rename` 完了までの微小な窓**に起きた外部変更 `C`・削除は検出できず、履歴にない `C` を置換したり削除済み原本を再作成し得る。
     - **`rename` 成功後の `std::fs::metadata` 失敗**（`atomic.rs:98`）では、原本が置換済みでも一般 IO エラーが返り得る（行 #47 で `B` 残存と断定せず再照会することで吸収する）。
     - **観測できない同一内容への復帰**（照合も watcher 通知も挟まずに外部で `B → C → B` と同一ハッシュへ戻った場合）は検出保証の外とする。
     - 通常の「自分の版」保存（`composed: false`）で原本へ `M` を書いたあとに追記 `M → M'` と外部変更 `C` が重なった場合、最新原稿 `M'` は Editor＋live 控えに残るが、追記前の旧 `M` の `recovery/discarded/` への退避は保証しない（`history/` の `after_save` はベストエフォート）。未表示の書込済み本文を `discarded/` へ必ず残す I7 保証の対象は部分決定（`composed: true`）の `UnseenBody` である。
     - プロセス強制終了時や削除失敗時に残った一時ファイル（`.<name>.<nanos>.tmp`）の後始末は保証しない（`list_discarded` および文書走査は一時ファイルを無視する）。

#### 4.2 中間クラッシュ点ごとのディスク状態と再起動リカバリ

| クラッシュ点 | 原本ディスク | App Data の live 控え | `recovery/discarded/`・`history/` | 再起動時の `open()` の挙動 |
|---|---|---|---|---|
| (a) `checking` または `backing_up` の `write_atomic` `rename` 前 | `B`（または `C`）未変更 | 直近永続化済みの `M`（`base = A`） | 退避未完了（`.tmp` が残っても無視） | `open()` が `M` (`base = A`) とディスク `B` / `C` を照合し `recovered (stale)` で開く |
| (b) `backing_up` 完了後、`keep_external_before_overwrite` 前 | `B`（または `C`）未変更 | 直近永続化済みの `M`（`base = A`） | `discarded/` に `B` あり | `recovered (stale)` で開く（`M` も `B` も保全済み） |
| (c) `keep_external_before_overwrite` 完了後、`write_atomic_checked` の `rename` 前 | `B`（または `C`）未変更 | 直近永続化済みの `M`（`base = A`） | `history/` (`external`) に `B`（stale 時は `discarded/` にも `B`） | `recovered (stale)` で開く（`M` も `B` も保全済み） |
| (d) `write_atomic_checked` の `rename` 完了後、`clearSaved` 前 | 完全な `M`（置換済み） | 直近永続化済みの `M`（または置換前の旧永続化版、`base = A`） | `history/` (`external`) に `B`（stale 時は `discarded/` にも `B`） | `findRecovery` が live とディスク `M` を比較: 一致すれば live を自動掃除して `clean`、旧版なら `base = A` により `recovered (stale)` として開きディスク `M` を自動上書きしない |
| (e) `clearSaved` 完了後 | 完全な `M` | 削除済み | `history/` (`external`) に `B`（stale 時は `discarded/` にも `B`） | `clean` で `M` を開く |

#### 4.3 自己点検（保証範囲内で「M や外部版が失われる／未確認の外部版を黙って上書きする行」= 0 件）

全 50 行を 1 行ずつ点検した結果:

- **画面の最新原稿 `M` / `M'`（クラッシュ時は永続化済み版）が失われる行: 0 件**
  - どの失敗・再競合・外部削除・送信前追記中止・中断（クラッシュ含む）でも、プロセス生存中は最新原稿 `M` / `M'` が Editor と live 控え予約に残り、クラッシュ時は永続化済みの live 控え（`base = A`）または置換済み原本から復元できる。
  - 利用者が明示的に捨てた行（#8 再読込・#10 破棄して閉じる・#39 `rechecking` 中の先行確定）では、`setAside` が `keepUnseen()` と `M` の `recovery/discarded/` への退避を完了したあとにだけ破棄を確定する。
  - 前回部分決定の未表示本文 `unseen` は、未決着に入る前の `idle` で `keepUnseen()` を必須実行（#3）するため I7 を通過しない。
  - 正常保存（#44）では、ディスクに `M` が書けて確認されたあとにだけ `clearSaved` で live 控えを削除する。
- **確認していない外部版（`C` / `D` / `B'`）を Quiet が黙って上書きする・失わせる行: 0 件**
  - 受付時に固定した `target = B` と `conflictEpoch` を照合し、二重押下や先行操作の更新を合流・失効させる（#4・#21・#30・#41）ため、`B` への押下で新版 `C` を上書きしない。
  - `checking` / `backing_up` / `rechecking` / `preparing` / `failed` のいずれでも原本へ書き込まず、`rechecking` は構造上書込へ戻らない（#33〜#41）。
  - `writing`（#44・#49）で原本を上書きできるのは、受付時固定 `B` に対する照合・前回 `unseen` 退避・stale 時 `recovery/discarded/` 退避・`history/` (`external`) 記録・最終照合をすべて完了したあとだけである（最終照合〜`rename` 間の極小窓と観測不能な同一内容復帰は §4.1 の境界どおり）。
  - `writing` で一般 IO エラーが返った場合（#47）も `B` 残存と断定せず収束再照会するため、誤った `B` 前提で上書きしない。

---

### 5. Issue #104 と Issue #105 の境界

Issue #104 と Issue #105 は同じ `keepMine()` の退避経路に触れるが、責務を次のように分離し、**単一の `SaveFlow` 状態機械を共有する**ことで干渉を防ぐ。

| 観点 | Issue #104（本 ADR ＋ 実装 PR 2） | Issue #105（後続 PR） |
|---|---|---|
| **解く問題** | 退避直前・退避中の外部変更（`CONFLICT`）や外部削除（`NOT_FOUND`）が監視通知遅延時に一般の退避失敗（`NOT_KEPT_MESSAGE`）として隠れ、最新外部版 `C` を確認できない問題、および再押下・遅延通知・置換結果不明時の誤判定。 | 送信前（`checking` / `backing_up` / `preparing`）の IME 入力／本文編集（`M → M'`）で保存が無言で止まり、再試行時に同一外部版 `B` を何度も `recovery/discarded/` へ書いて 50 件枠を消費する問題。 |
| **PR 2 で実装する範囲** | (1) `SaveFlow` に `checking` / `backing_up` / `rechecking`・`mismatch` 保持・受付スナップショット（`conflictEpoch`＋`target` 固定）を追加し、`keepMine()` を `saveChain` 上で状態機械駆動にする（`keepUnseen()` は未決着前の `idle` で必須実行）。<br>(2) `backupExternalRevision`（および `documentRevision`）の `CONFLICT`・`NOT_FOUND`・一般 IO 失敗を厳密に分類し、`CONFLICT` と `mismatch` は書込不可の `rechecking`（収束再照会規則・確認不能時 `incoming = null`）へ送る。一般 IO による書込失敗（#47）も `B` と断定せず収束再照会する。<br>(3) 送信前（`checking` / `backing_up` / `preparing` の `sendWrite` 直前、#20・#29・#43）に `M → M'` の追記が入ったら `syncPendingEdit` で同期し **`aborted_by_edit` として 0 損失で中止**する（送信後 `writing` / `verifying` の追記は #49 どおり `dirty` または `edited` 競合で残す）。 | (1) #104 が設けた送信前入力中止遷移（`aborted_by_edit`：#20・#29・#43）に対し、**未保存であることと再試行手順を明示する通知／バナー文言**を接続する。<br>(2) すでに退避済みの外部版（`{ path, loadId, contentHash }` 等）を状態機械のスコープで 1 か所に保持し、再試行時に**同一の外部版 `B` なら `backupExternalRevision` の重複実行を省く**（ただし外部版が `C ≠ B` へ変わった場合は必ず新規退避する）。 |
| **実装しない範囲（非干渉の約束）** | ・送信前入力中止専用の通知／バナー文言の変更（#105 の責務）。<br>・同一外部版 `B` の重複退避スキップ最適化（#105 の責務）。 | ・`CONFLICT` / `NOT_FOUND` のエラー分類や `rechecking` による収束再照会を別フラグで重複実装しない（#104 の `SaveFlow` をそのまま使う）。 |
| **状態機械どうしが干渉しない理由** | #104 の `SaveFlow` が「外部再競合（`rechecking → changed`）」「外部削除（`missing`）」「退避 IO 失敗（`backup_failed`）」「送信前入力中止（`aborted_by_edit`）」を**最初から別の遷移結果**として区別する。 | #105 は (a) `aborted_by_edit` の遷移先に通知表現を繋ぎ、(b) `checking → backing_up` の遷移条件に「退避済み外部版のハッシュ一致」を 1 か所だけ差し込む（`loadId` 変更・保存成功・`rechecking` で自動失効）。真偽値フラグの乱立や #104 の `CONFLICT` 経路との競合が起きない。 |

---

## 実装 PR（PR 2）での検証計画

`docs/playbooks/data-safety-pr.md` の手順 3〜5 に従い、PR 2 では以下を合わせて実装・検証する（独立レビュー指摘 1〜4 をすべて固定テスト化する）。

1. **純粋状態機械の単体テスト（`src/domain/document/save-flow.test.ts`）**:
   - `checking` / `backing_up` / `rechecking` の全遷移、`mismatch` が後続の `B` 通知で消えないこと、`rechecking` が `isUnsettled = false` で書込へ遷移できないこと、応答の `FlowKey` 照合。
2. **順序の固定回帰テスト（`src/services/document-service/recovery.test.ts`・`document-service.test.ts`）**:
   - **指摘 #1（再押下）**: 通知なしで `B` に対する `keepMine()` を 2 回続けて呼び、1 回目が退避 `CONFLICT` で `incoming = C` になったとき、利用者が選び直すまで保存 0 回・原本 `C`・原稿 `M` であることを検証する。
   - **指摘 #2（再照会と競合）**:
     - `backupExternalRevision` の `CONFLICT`（通知遅延・`B → C → B` 復帰を含む）、`C` 観測後の遅延 `B` 通知（`mismatch` 非消去）、`rechecking` 照会中の遅延 `B` 通知（`C` を `B` へ巻き戻さない再照会収束）と新版 `D` 通知、読取失敗・上限未収束（`incoming = null`）。
     - 退避成功後の純粋な `B` 重複通知（未決着 `backing_up` のまま有界再照合して再開／不一致時は `rechecking`）。
     - `rechecking` 中の `close(discard)`・`reloadFromDisk`（`commit` 前後 2 通りの順序）、外部削除通知と応答の重なり（`missing` を `conflict` へ戻さない）、入力 `M → M'` と応答の重なり（`M'` を旧 `M` で覆わない）。
   - **指摘 #3（未表示本文とロック順）**: 前回部分決定の `unseen` が残る状態で `keepMine()` を呼んだとき、未決着に入る前に `keepUnseen()` が実行され、失敗時は `conflict` 維持・退避 0 回・保存 0 回となること。
   - **指摘 #4（置換結果不明と送信前／送信後追記）**:
     - `writing` で一般 IO エラー（`rename` 成功後 `metadata` 失敗の模擬を含む）が返ったとき、`B` と断定せず再照会して実ディスク版（確認不能時は `null`）を反映すること。
     - 送信前（`checking` / `backing_up` / `preparing`）の `M → M'` 追記で送信中止（原本未書込・`M'` 保持）すること、および送信後（`writing` / `verifying`）の追記は `dirty`（部分決定は `edited` 競合＋`unseen` 退避）で残ること。
   - 比べる画面（`decideConflict(B, "mine")`）から stale 競合の退避 `CONFLICT` が起きたときに `outcome: "changed"` で最新外部版 `C` の差分へ再生成されること。
3. **モデル検査の拡張（`src/services/document-service/save-flow-model.test.ts`、G-063）**: `backupExternalRevision` に対する `silent`（`CONFLICT` 誘発）・`remove`（`NOT_FOUND` 誘発）・`failAfter`・連続 `keepMine`・`rechecking` 中の割り込み（削除／入力／破棄／再読込）の差し込みと陽性対照を追加し、不変条件 I1〜I8 を検証する。
4. **実アプリ経路の E2E（`e2e-native/`）**: PR #96 独立レビュー指摘 #4 で未検証だった `backup_external_revision` の実 Rust command 経路（`lib.rs` 登録・`expected` 照合・`CONFLICT` 時の再競合確認）を通す。
5. **仕様・台帳の同期（PR 2 で実施）**: 実装完了に合わせて本 ADR の Status を `Accepted` へ更新し、`.specs/decisions/039-recovery-external-backup.md`・`.specs/domain/file-lifecycle.md`・`.specs/quality/guards.md`（G-020 / G-063）を同期する。
