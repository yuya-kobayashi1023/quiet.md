# ADR-041 — 外部版の退避中の再競合を状態機械で識別し、最新の外部版を再確認できるようにする（#104 設計）

Status: Proposed（PR 1/2: 状態遷移表・不変条件・#104/#105 境界の設計。実装は PR 2）

## 背景

PR #96（ADR-039）の独立レビュー指摘 #2（Issue #104）で、古い控え由来の競合（`stale`）で「自分の変更を残す」（`keepMine`）を選んだとき、次の経路に穴があることが分かった。

1. `keepMine()` の `native.documentRevision(path)` と `native.backupExternalRevision(path, B)` のあいだに外部変更（`B → C`）が起きると、Rust の `backup_external_revision` は `NativeError("CONFLICT")` を返す（`src-tauri/src/settings/mod.rs:207-211`）。
2. しかし現行の `DocumentService.keepMine()`（`src/services/document-service/index.ts:1174-1187`）は `backupExternalRevision` のすべての失敗を `.then(() => true, () => false)` で単一の `false` に潰しているため、監視通知が遅れると:
   - 再競合（`CONFLICT`）が一般の退避失敗メッセージ（`NOT_KEPT_MESSAGE`:「ファイルの今の内容を退避できないため、上書きしませんでした。」）として表示される。
   - `incoming` が古い `B` のまま更新されないため、比べる画面（`decideConflict(B, "mine")`）でも `outcome: "changed"` と判定されず、最新外部版 `C` で差分を作り直さずに閉じてしまう。
   - 外部削除（`NOT_FOUND`）が退避直前に起きた場合も `NOT_KEPT_MESSAGE` へ誤分類され、`missing` に遷移しない。
3. 根本原因は、`keepMine()` の事前照合（`documentRevision`）と外部版退避（`backupExternalRevision`）が `SaveFlow`（`src/domain/document/save-flow.ts`）と `saveChain` の**外**に置かれており、通知の取りこぼし防止（`noteNotice` / `takeNotice`）や失敗時の最新盤再照会（`failed`）の仕組みを使っていないことにある（`docs/knowledge/independent-review-rounds-data-loss.md`）。

本 ADR は `docs/playbooks/data-safety-pr.md` に従い、実装（PR 2）の前に以下を確定する。

- 1 行の不変条件
- 既存の `SaveFlow` を拡張した単一の状態機械（新しい真偽値フラグを足さない）
- 触る全状態・全出来事の状態遷移表と「0 件損失」自己点検
- Issue #104 と Issue #105 の明確な実装境界

---

## 決定

### 1. 不変条件（1 行）

> **`SaveFlow` が `B` の照合と退避を完了して原本保存に成功するまで、原本を上書きせず・基準版 `A` と live の控え（原稿 `M`）を変えず、途中で `B` との不一致・削除・確認不能が起きたら必ず最新状態（再競合 `C`／未確認 `null`／欠落 `missing`）へ戻して `M` と外部版の両方を残す。**

- 新しい真偽値フラグ（`backingUp`、`reconflicted`、`inFlight` 等）は追加しない。
- `src/domain/document/save-flow.ts` の `SaveFlow` を単一の正本として拡張し、`DocumentService.keepMine()` の事前照合・退避・再照会を `saveChain` 上で直列実行する（ロック順序は既存の `saveChain → queueRecovery` を厳守し、デッドロックを起こさない）。
- 常設 UI・設定項目は増やさない（`principles.md` §11 (a)(b)(c)、`AGENTS.md` §4）。再競合時は既存の競合バナー（`CONFLICT_CHANGED_MESSAGE`:「ファイルが外で再び変更されました。もう一度選んでください。」）と既存の「差分を見る」／比べる画面の再生成で表現する。

---

### 2. 状態機械の拡張（`src/domain/document/save-flow.ts`）

現行の `SaveFlow`（`idle → preparing → writing → verifying → settled → idle` および `failed → idle`）の前段に、競合解消の照合・退避・再照会の 3 状態を加える。

```text
          beginCheck          needBackup             backupOk / noBackup
  idle ──────────────▶ checking ───────────▶ backing_up ──────────────────▶ preparing ──▶ writing ──▶ verifying ──▶ settled ──▶ idle
                         │  │                 │   │                            │             │           ▲  │
              changed /  │  │ missing /       │   │ CONFLICT / held notice     │ abort       │ fail      └──┘ (notice 残れば再照合)
              not_found /│  │ io_err / edit   │   ▼                            ▼             ▼
              io_err /   ▼  │                 │  rechecking ───────────────▶ idle          failed ──▶ idle
              edit      idle◄─────────────────┘  (documentRevision + takeNotice)
                              missing / io_err / edit
```

各状態の性質（`SaveFlow` 内で 1 か所に集約する）:

| `SaveFlow.phase` | `isNoting`（通知を `flow.notice` に保持） | `isUnsettled`（`canLeave = false`・`setAside` が決着待ち） | `session.saveState` | 役割 |
|---|---|---|---|---|
| `idle` | `false` | `false` | `conflict` 等 | 待機中 |
| `checking` | `true` | `true` | `conflict` 維持 | `documentRevision(path)` で `B` を事前照合 |
| `backing_up` | `true` | `true` | `conflict` 維持 | stale 競合時のみ `queueRecovery(() => backupExternalRevision(path, B))` を実行（live 控えには触れない: ADR-039 / ADR-040） |
| `rechecking` | `true` | `false` | `conflict` 維持 | 退避の `CONFLICT` または保留通知を受け、`documentRevision(path)` と `takeNotice` で最新外部版を照会（原本未書込のため `failed` と同じく `isUnsettled = false`） |
| `preparing` | `true` | `true` | `saving` | `keepUnseen()` ＋ `prepareSnapshot()`（既存） |
| `writing` | `true` | `true` | `saving` | `saveDocument({ expectedRevision: B, keepExternal: true })`（既存） |
| `verifying` | `true` | `true` | `saving` | 書込後に届いた通知があれば `checkDisk` で再照合（既存） |
| `failed` | `true` | `false` | `saving` → `conflict` / `missing` | 書込拒否後の最新盤照会（既存） |
| `settled` | `false` | `false` | 決着後の状態 | session・Editor へ同期反映済み、live 控えの片付け中（既存） |

設計上の要点:

1. **退避エラーの厳密な分類（`backing_up`）**:
   - `error.code === "CONFLICT"` → `rechecking` へ遷移（一般退避失敗 `NOT_KEPT_MESSAGE` に潰さない）。
   - `error.code === "NOT_FOUND"` → `saveState = "missing"`、`incoming = null` へ遷移し、`writeLatest` で `M` を live 控えに残す。
   - その他（`IO_ERROR` / `PERMISSION_DENIED` / `UNSUPPORTED_ENCODING` / `OUT_OF_SCOPE` 等）→ `conflict` にとどまり、`incoming = B`・`stale`・`base = A` を維持して `NOT_KEPT_MESSAGE` を表示する（ただし退避中に外部変更通知 `C` が届いていれば再競合を優先する）。
2. **`rechecking` における最新版の合成規則**:
   - `rechecking` に入る直前の `flow.notice`（`B` と異なる内容ハッシュの通知があれば `priorNotice` として保持）を退避してから `notice` を空にして `documentRevision(path)` を呼ぶ。
   - 照会中にさらに新しい通知 `D` が届けば `takeNotice` が `D` を返す。採用順は **`takeNotice ?? read ?? priorNotice`** とし、古い読取結果 `C` でより新しい通知 `D` を巻き戻さない。
   - `documentRevision` が `NOT_FOUND` なら `missing` へ遷移する。
   - すべて確認不能（`read` 失敗かつ `priorNotice` なし）なら、**古い `incoming = B` を残さず `incoming = null` へクリア**し、`CONFLICT_CHANGED_MESSAGE` を出して次回操作時の再確認を強制する（`docs/knowledge/conflict-decide-against-b.md`:「確かめられなかった」は「違っていた」と同じに扱う）。
3. **明示的な結果返却（`B → C → B'` 対策）**:
   - `keepMine(expected?)` の内部遷移結果として `"resolved" | "changed" | "unresolved"` を返す。これにより、`B → C → B'` で内容ハッシュが偶然 `B` に戻った場合でも、`decideConflict(B, "mine")` が `incoming.contentHash !== B.contentHash` の推測に頼らず確実に `outcome: "changed"` を返し、比べる画面を再確認させられる。
4. **書込拒否時（`writing → failed`）の文言整合**:
   - 競合解消の `saveDocument`（`resolution != null`）が `CONFLICT` で拒否された場合も、最新盤 `C` を `incoming` へ反映し、`CONFLICT_CHANGED_MESSAGE` で再確認を促す（通常の `save()` での古い控え初回競合は従来どおり `STALE_CONFLICT_MESSAGE` を維持する）。

---

### 3. 状態遷移表（全 42 行）

記号の定義:

- **`M`**: 画面の原稿（`session.text`。未同期の IME 入力は `syncPendingEdit` で取り込んだ最新本文。途中の追加入力後は **`M'`**）
- **`A`**: `M` の基準版（`session.revision`。古い控えでは原本より古い `base` で、保存成功まで変えない）
- **`B`**: 利用者が確認済み／比較中の外部版（バナーでは `incoming.revision`、比べる画面では `expected = B`）
- **`C` / `D`**: `B` のあとにエディタ外でディスクに書かれた新しい外部版（通知あり・遅延／通知なしを含む）
- **`B'`**: `B → C → B'` のように内容ハッシュが `B` と同じに戻った外部版（更新時刻等が異なる再変更）

| # | 状態 | 来る出来事 | 次の状態 | 画面の原稿 M と外部版がどこに残るか |
|---|---|---|---|---|
| 1 | `idle (conflict)` | バナー「自分の変更を残す」または「もう一度試す」（`keepMine()`） | `checking`（`syncPendingEdit` 後に `documentRevision` を開始） | **M**: Editor ＋ live 控え（`base = A`）。**外部版**: ディスクに `B`（未変更） |
| 2 | `idle (conflict)` | 「差分を見る」（`openConflictCompare`） | `idle (conflict)`（`compare.view` 表示・Editor 読取専用。開く前に `writeLatest` で即時控え化） | **M**: Editor ＋ live 控え（`base = A`）＋比べる画面の `mine`。**外部版**: ディスクに `B` ＋比べる画面の `theirs` |
| 3 | `idle (conflict)` | 比べる画面「すべて自分の版」／全塊自分確定（`decideConflict(B, "mine")`）で既に `incoming ≠ B`（`C` に更新済み） | `idle (conflict)`（退避・書込せず `outcome: "changed"` → 比べる画面を `C` で再生成） | **M**: Editor ＋ live 控え（`base = A`）。**外部版**: ディスクに `C`（`incoming = C`） |
| 4 | `idle (conflict)` | 比べる画面「すべて自分の版」／全塊自分確定（`decideConflict(B, "mine")`）で `incoming === B` | `checking`（`expected = B` で `documentRevision` を開始） | **M**: Editor ＋ live 控え（`base = A`）。**外部版**: ディスクに `B`（未変更） |
| 5 | `idle (conflict)` | ディスクから再読込（`reloadFromDisk`）／比べる画面「すべて外部の版」（`decideConflict(B, "theirs")`） | `idle (clean)`（`expected = B` で読込結果が `C ≠ B` なら `idle (conflict)` のまま `C` で再生成） | **M**: 解決時は `recovery/discarded/` へ退避済み（未解決時は Editor ＋ live 控え）。**外部版**: ディスク＋Editor に `B`（再変更時はディスクに `C`） |
| 6 | `idle (conflict)` | 閉じる（通常 `close()`）／文書切替（`open(other)`）／改名（`rename()`） | `idle (conflict)`（`canLeave = false` のため離脱を拒否し、終了確認モーダルへ委ねる） | **M**: Editor ＋ live 控え（`base = A`）。**外部版**: ディスクに `B`（未変更） |
| 7 | `idle (conflict)` | 破棄して閉じる（`close(discard)`） | `idle (closed)`（`setAside` で `M` を `discarded/` へ移してから閉じる。退避失敗・確認中追記時は `idle (conflict)`） | **M**: `recovery/discarded/`（中止時は Editor ＋ live 控え）。**外部版**: ディスクに `B`（未変更） |
| 8 | `idle (conflict)` | IME 変換／本文入力（`edit` / `markPendingEdit`） | `idle (conflict)`（`M → M'`。`conflict` 維持、autosave 抑止、4 秒周期の live 控え予約） | **M'**: Editor ＋ live 控え（`base = A`、定期書込で更新）。**外部版**: ディスクに `B`（未変更） |
| 9 | `idle (conflict)` | 外部変更通知 `C`（watcher） | `idle (conflict)`（`incoming = C` へ更新、バナー維持） | **M**: Editor ＋ live 控え（`base = A`）。**外部版**: ディスクに `C`（`incoming = C`） |
| 10 | `idle (conflict)` | 外部削除通知（watcher） | `idle (missing)`（`saveState = "missing"`、autosave 抑止） | **M**: Editor ＋ live 控え（`base = A`）。**外部版**: エディタ外で削除済み（Quiet は原本未変更） |
| 11 | `checking` | `documentRevision` が `B` と一致（`stale` あり、通知・編集・削除なし） | `backing_up`（`backupExternalRevision(path, B)` を開始） | **M**: Editor ＋ live 控え（`base = A`）。**外部版**: ディスクに `B`（未変更） |
| 12 | `checking` | `documentRevision` が `B` と一致（`stale` なし、通知・編集・削除なし） | `preparing`（`backupExternalRevision` を経ず `performSave(B, keepExternal: true)` へ） | **M**: Editor ＋ live 控え（`base = A`）。**外部版**: ディスクに `B`（未変更） |
| 13 | `checking` | `documentRevision` が `C ≠ B` を返す、または `incoming` が `null` だった（監視通知遅延を含む） | `idle (conflict)`（`incoming` を `takeNotice ?? C` へ更新、再競合／確認済みメッセージ表示、`outcome: "changed"`） | **M**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版**: ディスクに `C`（`incoming = C` で差分確認・再選択可） |
| 14 | `checking` | `documentRevision` が `NOT_FOUND` を返す（監視通知前の外部削除） | `idle (missing)`（`saveState = "missing"`、`incoming = null`、原本未書込） | **M**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版**: エディタ外で削除済み |
| 15 | `checking` | `documentRevision` が IO / 権限エラー等で失敗（確認不能） | `idle (conflict)`（上書きせず競合維持、確認不能メッセージ表示、`outcome: "unresolved"`） | **M**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版**: ディスクに `B` または最新外部版（Quiet は未上書き） |
| 16 | `checking` | 照合中に外部変更通知 `C`（または同ハッシュ通知 `B'`）が届く | `checking` 継続（`noteNotice` が `flow.notice` に記録、`C ≠ B` は `incoming = C` 即時更新）→ 応答後に `idle (conflict)`（`CONFLICT_CHANGED_MESSAGE`、`outcome: "changed"`） | **M**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版**: ディスクに最新 `C` / `B'`（`incoming` 更新済み、古い照合結果で上書きしない） |
| 17 | `checking` | 照合中に外部削除通知が届く | `idle (missing)`（`handleExternalDelete` が `missing` 化、応答後に書込中止＋`writeLatest`） | **M**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版**: エディタ外で削除済み |
| 18 | `checking` | 照合中に IME 入力／本文編集（`M → M'`）が入る【**#105 境界**】 | `idle (conflict)`（`M` での保存を中止、原本未書込。**#104**: 無損失保証 / **#105**: 中止通知と再試行案内） | **M'**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版**: ディスクに `B`（未変更） |
| 19 | `checking` | 照合中に二重クリック（`keepMine` 再押下）／閉じる／破棄して閉じる／再読込 | `checking` 継続（`saveChain`＋`isUnsettled` で直列化。並列退避を起こさず、離脱・破棄は決着後の最新 `session` で `unchanged()` 再判定） | **M**: Editor ＋ live 控え（`base = A`）。**外部版**: ディスクに `B`（未変更） |
| 20 | `backing_up` | 退避成功（通知・編集・削除なし） | `preparing`（`B` を `expectedRevision` として `performSave(keepExternal: true)` へ） | **M**: Editor ＋ live 控え（`base = A`、live には触れない）。**外部版 `B`**: ディスク ＋ `recovery/discarded/` |
| 21 | `backing_up` | 退避直前・退避中に外部版が `B → C` へ更新され `CONFLICT` が返る（**#104 主経路・監視通知遅延**） | `rechecking`（`CONFLICT` を一般退避失敗に潰さず、最新ディスク版照会へ遷移） | **M**: Editor ＋ live 控え（`base = A`）。**外部版 `C`**: ディスクに `C`（原本未上書き。`B` は外部ツールが更新済み） |
| 22 | `backing_up` | 退避中に外部変更通知 `C`（`C ≠ B`）が届く（退避が成功・`CONFLICT`・IO 失敗のいずれを返しても） | `idle (conflict)`（`flow.notice` と `incoming = C` を優先し書込へ進まない、`CONFLICT_CHANGED_MESSAGE`、`outcome: "changed"` で比べる画面を再生成） | **M**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版**: ディスクに `C`（退避が先に済んでいれば `B` も `recovery/discarded/` に残る） |
| 23 | `backing_up` | 退避中に同ハッシュの通知 `B'`（重複通知または `B → C → B'`）が届き、退避が成功 | `rechecking`（`flow.notice` を捨てず `documentRevision` で実ディスクを再照合。`sameRevision(now, B)` なら `preparing`、異なれば `idle (conflict)` の `changed` へ） | **M**: Editor ＋ live 控え（`base = A`）。**外部版**: ディスクに `B'`（または最新 `C`）＋ `recovery/discarded/` に `B` |
| 24 | `backing_up` | 退避直前・退避中に外部削除され `NOT_FOUND` が返る（または外部削除通知が届く） | `idle (missing)`（`NOT_KEPT_MESSAGE` へ誤分類せず `missing` へ遷移、`incoming = null`、原本未書込） | **M**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版**: エディタ外で削除済み（退避が先に済んでいれば `B` は `recovery/discarded/` にも残る） |
| 25 | `backing_up` | 退避が `CONFLICT` / `NOT_FOUND` 以外で失敗（`IO_ERROR` / `PERMISSION_DENIED` / `UNSUPPORTED_ENCODING` 等） | `idle (conflict)`（上書き中止、`incoming = B`・`stale`・`base = A` 維持、`NOT_KEPT_MESSAGE` 表示、`outcome: "unresolved"`） | **M**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版 `B`**: ディスクに `B`（原本未上書き） |
| 26 | `backing_up` | 退避中に IME 入力／本文編集（`M → M'`）が入る【**#105 境界**】 | `idle (conflict)`（`M` での保存を中止、原本未書込。**#104**: 無損失保証 / **#105**: 中止通知・再試行案内・同一版 `B` の重複退避抑止） | **M'**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版 `B`**: ディスクに `B`（退避完了済みなら `recovery/discarded/` にも `B`） |
| 27 | `backing_up` | 退避中に二重クリック（`keepMine` 再押下）／閉じる／破棄して閉じる／再読込／差分確認 | `backing_up` 継続（`saveChain`＋`isUnsettled` で直列化。二重退避を防止し、離脱・破棄は決着後の最新 `session` で `unchanged()` 再判定） | **M**: Editor ＋ live 控え（`base = A`）。**外部版 `B`**: ディスクに `B` |
| 28 | `backing_up` | 退避中・退避直後にアプリがクラッシュ／強制終了する | プロセス停止（再起動時は `open()` が live 控え `M` (`base = A`) とディスク `B` / `C` を照合し `recovered (stale)` で開く） | **M**: App Data の live 控え（`base = A`、退避は live に触れない）。**外部版**: ディスクに `B` / `C`（完了済みなら `recovery/discarded/` にも `B`） |
| 29 | `rechecking` | `documentRevision` が `C` を返す（照会中に新しい通知なし） | `idle (conflict)`（`incoming = C`、`CONFLICT_CHANGED_MESSAGE`、`stale`・`base = A` 維持、`outcome: "changed"` で比べる画面を `C` で再生成） | **M**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版 `C`**: ディスクに `C`（`incoming = C` で差分確認・再選択可） |
| 30 | `rechecking` | `documentRevision` 照会中に watcher からさらに新しい通知 `D` が届く | `idle (conflict)`（`takeNotice` が `D` を優先採用し古い `C` へ巻き戻さない。`CONFLICT_CHANGED_MESSAGE`、`outcome: "changed"`） | **M**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版 `D`**: ディスクに `D`（`incoming = D`） |
| 31 | `rechecking` | `documentRevision` が `B'` を返す（`B → C → B'` と同一内容へ戻った） | `idle (conflict)`（退避・保存ともに未完了のため `incoming = B'`、`CONFLICT_CHANGED_MESSAGE`、状態機械が明示的に `outcome: "changed"` を返して再確認させる） | **M**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版 `B'`**: ディスクに `B'`（原本未上書き） |
| 32 | `rechecking` | `documentRevision` が `NOT_FOUND` を返す（または照会中に外部削除通知） | `idle (missing)`（`saveState = "missing"`、`incoming = null`、比べる画面は自動終了） | **M**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版**: エディタ外で削除済み |
| 33 | `rechecking` | `documentRevision` が IO / 権限エラー等で失敗（最新盤を確認不能、`priorNotice` なし） | `idle (conflict)`（**古い `incoming = B` を残さず `incoming = null` へクリア**、`CONFLICT_CHANGED_MESSAGE`、`outcome: "changed"`。次回選択時は必ず再確認を強制） | **M**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版**: ディスクに最新外部版（Quiet は未上書き、次回確認まで上書き不可） |
| 34 | `rechecking` | 照会中に IME 入力／本文編集（`M → M'`）が入る | `idle (conflict)`（`M'` を保持しつつ `incoming` と `CONFLICT_CHANGED_MESSAGE` を最新化、`base = A` 維持） | **M'**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版**: ディスクに最新 `C` / `D`（`incoming` 更新済み） |
| 35 | `rechecking` | 照会中に破棄して閉じる（`close(discard)`）または再読込（`reloadFromDisk`）が確定する | `idle (closed)` または `idle (clean)`（`rechecking` は `isUnsettled = false` のため止めず、完了後の `sessionFor(key)` 不一致で古い競合を復活させない） | **M**: `recovery/discarded/` へ退避済み。**外部版**: ディスクに最新外部版（再読込時は Editor にも反映） |
| 36 | `preparing` | `keepUnseen()` 失敗（未表示の部分決定本文を退避できない） | `idle (conflict)`（原本未書込、`NOT_KEPT_MESSAGE`、不変条件 I7 を保持） | **M**: Editor ＋ live 控え（`base = A`）。未表示本文: メモリ `unseen` に保持し次周期で再試行。**外部版 `B`**: ディスク（stale 時は `recovery/discarded/` にも `B`） |
| 37 | `preparing` | `prepareSnapshot` 待ち中に外部変更 `C` または削除通知が届く | `idle (conflict)` または `idle (missing)`（原本へ書かずに中止、`writeLatest` 実行） | **M**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版**: ディスクに `C`（削除時は外で削除済み。stale 時は `recovery/discarded/` に `B`） |
| 38 | `writing` | `saveDocument(expected = B, keepExternal: true)` 成功（通知・追記なし） | `verifying` → `settled` → `idle (clean)`（`stale = null`、`revision = written`、`clearSaved` で live 控え削除） | **M**: ディスク ＋ Editor（保存済み）。**外部版 `B`**: 変更履歴 `history/` (`external`)（stale 時は `recovery/discarded/` にも `B`） |
| 39 | `writing` | 退避完了後・書込前に外部版が `B → C` へ変わり、Rust が `CONFLICT` を返す（通知遅延含む） | `failed` → `idle (conflict)`（`documentRevision`＋`takeNotice` で `incoming = C`、`CONFLICT_CHANGED_MESSAGE`、`stale`・`base = A` 維持、`outcome: "changed"`） | **M**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版 `B`**: `recovery/discarded/`（stale 時）。**外部版 `C`**: ディスク（`incoming = C`、次回再試行で `C` も退避対象） |
| 40 | `writing` | Rust が `EXTERNAL_NOT_KEPT` / `EXTERNAL_TOO_LARGE` / その他 IO エラーを返す | `failed` → `idle (conflict)`（原本未上書き、`incoming = B`、`notKept: "failed"` / `"too_large"` 等、`save_error` に落とさず競合維持） | **M**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版 `B`**: ディスク（stale 時は `recovery/discarded/` にも `B`） |
| 41 | `writing` | 退避完了後・書込前に外部削除され、Rust が `NOT_FOUND` を返す | `failed` → `idle (missing)`（原本未作成、`incoming = null`） | **M**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版 `B`**: `recovery/discarded/`（stale 時。原本は外で削除済み） |
| 42 | `writing` / `verifying` | 書込成功後に追記（`M → M'`）・応答前の外部変更 `C`・確認不能・外部削除が重なる | `verifying` → `settled` → `idle (dirty / conflict / missing)`（`checkDisk`＋`settleWrite` に従い、未確認のまま `clean` にしない。`clearSaved` は `clean` 確定時のみ） | **M / M'**: Editor ＋ live 控え（`M` はディスクまたは `discarded/` にも残る）。**外部版 `B`**: `history/` (`external`)（stale 時は `recovery/discarded/` にも `B`）。**外部版 `C`**: ディスク |

---

### 4. 自己点検（「M や外部版がどこにも残らない行」= 0 件）

全 42 行を 1 行ずつ点検した結果:

- **画面の原稿 `M`（および途中追記 `M'`）が失われる行: 0 件**
  - どの失敗・再競合・外部削除・中断（クラッシュ含む）でも、`M` / `M'` は Editor と live 控え（`base = A`）に残る。
  - 利用者が明示的に捨てた行（#5 再読込・#7 破棄して閉じる・#35 照会中の破棄／再読込）では、`setAside` が `recovery/discarded/` へ退避したあとにだけ破棄を確定する。
  - 正常保存（#38）では、ディスクに `M` が書けて確認されたあとにだけ `clearSaved` で live 控えを削除する。
- **外部版（`B` / `C` / `D` / `B'`）が Quiet により失われる行: 0 件**
  - `checking` / `backing_up` / `rechecking` / `preparing` / `failed` のいずれでも原本へ書き込まないため、ディスク上の最新外部版は一切上書きされない。
  - `writing`（#38・#42）で原本を上書きできるのは、Rust が `expected = B` の一致を照合し、`history/` への `external` 記録（必須）と、stale 競合時の `recovery/discarded/` への退避を完了したあとだけである。
  - エディタ外で削除された行（#10・#14・#17・#24・#32・#41）および退避前に外部ツールが `B → C` へ書き換えた行（#21）では、Quiet は原本を破壊せず、最新状態（`missing` または最新外部版 `C`）を画面へ反映する。

---

### 5. Issue #104 と Issue #105 の境界

Issue #104 と Issue #105 は同じ `keepMine()` の退避経路に触れるが、責務を次のように分離し、**単一の `SaveFlow` 状態機械を共有する**ことで干渉を防ぐ。

| 観点 | Issue #104（本 ADR ＋ 実装 PR 2） | Issue #105（後続 PR） |
|---|---|---|
| **解く問題** | 退避直前・退避中の外部変更（`CONFLICT`）や外部削除（`NOT_FOUND`）が監視通知遅延時に一般の退避失敗（`NOT_KEPT_MESSAGE`）として隠れ、最新外部版 `C` を確認できない問題。 | 退避待ち・保存待ちのあいだの IME 入力／本文編集（`M → M'`）で保存が無言で止まり、再試行時に同一外部版 `B` を何度も `recovery/discarded/` へ書いて 50 件枠を消費する問題。 |
| **PR 2 で実装する範囲** | (1) `SaveFlow` に `checking` / `backing_up` / `rechecking` を追加し、`keepMine()` を `saveChain` 上で状態機械駆動にする。<br>(2) `backupExternalRevision` の `CONFLICT` を `rechecking` へ、`NOT_FOUND` を `missing` へ、それ以外を `NOT_KEPT_MESSAGE` へ厳密に分類する（`documentRevision` の `NOT_FOUND`・失敗も同様に分類）。<br>(3) `rechecking` で `takeNotice ?? read ?? priorNotice` により最新 `incoming`（確認不能時は `null`）と `CONFLICT_CHANGED_MESSAGE` を更新し、明示的な `outcome: "changed"` で比べる画面を最新外部版で再生成する。<br>(4) 退避中に `M → M'` の入力が入った場合は **0 損失（原本未上書き・`M'` を Editor＋live 控えに保持）** を保証して安全に中止する。 | (1) `checking` / `backing_up` / `preparing` でローカル編集（`M → M'`）により保存を中止した遷移（`aborted_by_edit`）に対し、**未保存であることと再試行手順を明示する通知／バナー文言**を出す。<br>(2) すでに退避済みの外部版（`{ path, loadId, contentHash }` 等）を状態機械のスコープで 1 か所に保持し、再試行時に**同一の外部版 `B` なら `backupExternalRevision` の重複実行を省く**（ただし外部版が `C ≠ B` へ変わった場合は必ず新規退避する）。 |
| **実装しない範囲（非干渉の約束）** | ・退避中入力による中止専用の通知／バナー文言の変更（#105 の責務）。<br>・同一外部版 `B` の重複退避スキップ最適化（#105 の責務）。 | ・`CONFLICT` / `NOT_FOUND` のエラー分類や `rechecking` による最新外部版の再確認ロジックを別フラグで重複実装しない（#104 の `SaveFlow` をそのまま使う）。 |
| **状態機械どうしが干渉しない理由** | #104 の `SaveFlow` が「外部再競合（`rechecking → changed`）」「外部削除（`missing`）」「退避 IO 失敗（`backup_failed`）」「ローカル入力中止（`aborted_by_edit`）」を**最初から別の遷移結果**として区別する。 | #105 は (a) `aborted_by_edit` の遷移先に通知表現を繋ぎ、(b) `checking → backing_up` の遷移条件に「退避済み外部版のハッシュ一致」を 1 か所だけ差し込む（`loadId` 変更・保存成功・`rechecking` で自動失効）。真偽値フラグの乱立や #104 の `CONFLICT` 経路との競合が起きない。 |

---

## 実装 PR（PR 2）での検証計画

`docs/playbooks/data-safety-pr.md` の手順 3〜5 に従い、PR 2 では以下を合わせて実装・検証する。

1. **純粋状態機械の単体テスト（`src/domain/document/save-flow.test.ts`）**: `checking` / `backing_up` / `rechecking` の全遷移、`noteNotice` の保持、`takeNotice` 優先、応答の `FlowKey` 照合。
2. **順序の回帰テスト（`src/services/document-service/recovery.test.ts`・`document-service.test.ts`）**:
   - `backupExternalRevision` の前・途中（応答前）・後に、監視通知なしの `B → C`（`CONFLICT`）、`rechecking` 中のさらなる通知 `D`、`B → C → B'`、`rechecking` 読取失敗（`incoming = null`）、外部削除（`NOT_FOUND`）、一般 IO 失敗（`NOT_KEPT_MESSAGE`）、IME/本文入力（0 損失）、二重クリック、閉じる／破棄／再読込を 1 つずつ挟み、`M` と外部版の中身を検証する。
   - 比べる画面（`decideConflict(B, "mine")`）から stale 競合の退避 `CONFLICT` が起きたときに `outcome: "changed"` で最新外部版 `C` の差分へ再生成されることを検証する。
3. **モデル検査の拡張（`src/services/document-service/save-flow-model.test.ts`、G-063）**: `backupExternalRevision` に対する `silent`（`CONFLICT` 誘発）および `remove`（`NOT_FOUND` 誘発）の差し込みと陽性対照を追加し、不変条件 I1〜I8 を検証する。
4. **実アプリ経路の E2E（`e2e-native/`）**: PR #96 独立レビュー指摘 #4 で未検証だった `backup_external_revision` の実 Rust command 経路（`lib.rs` 登録・`expected` 照合・`CONFLICT` 時の再競合確認）を通す。
5. **仕様・台帳の同期（PR 2 で実施）**: 実装完了に合わせて本 ADR の Status を `Accepted` へ更新し、`.specs/decisions/039-recovery-external-backup.md`・`.specs/domain/file-lifecycle.md`・`.specs/quality/guards.md`（G-020 / G-063）を同期する。
