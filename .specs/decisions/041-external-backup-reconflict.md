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
    │  │                                │  │    │                                              │  │          │           ▲  │
    │  │ (stale なし & B 一致)──────────┼──┼────┼─────────────────────────────────────────────▶┘  │          │           └──┘ (notice 残れば再照合)
    │  │                                │  │    │                                              │  │          ▼
    │  │ (mismatch 観測)                │  │    │ (CONFLICT / mismatch 観測 /                  │  │ (mismatch /    failed ──(収束再照会)──▶ idle
    │  ▼                                │  │    │  重複 B 検証で不一致)                         │  │  conflict)
    │ rechecking ◀──────────────────────┼──┼────┴──────────────────────────────────────────────┼──┘
    │  │ (書込不可・収束再照会のみ)       │  │                                                  │ abort (delete / editのみ)
    │  ▼                                ▼  ▼                                                  ▼
    └▶ idle ◀──────────────────────────┘  idle                                               idle
       (target=null 確認 / NOT_FOUND /     (原本 NOT_FOUND / 退避先失敗 / 送信前 editのみ /
        IO失敗 / 送信前 editのみ / 収束不能) 重複 B 検証で確認不能)
```

各状態の性質（`SaveFlow` 内で 1 か所に集約する）:

| `SaveFlow.phase` | `isNoting`（通知を `flow` に記録） | `isUnsettled`（`canLeave = false`・`setAside` が決着待ち） | 原本書込へ進めるか | `session.saveState` | 役割 |
|---|---|---|---|---|---|
| `idle` | `false` | `false` | — | `conflict` 等 | 待機中。**`keepUnseen()` は未決着に入る前の `idle` で実行する** |
| `checking` | `true` | `true` | 可（条件一致時のみ） | `conflict` 維持 | 受付時に固定した `target = B` を `documentRevision(path)` で事前照合（`target = null` は現在盤の確認提示のみで終了） |
| `backing_up` | `true` | `true` | 可（退避成功＋不一致なし＋保留 `B` 検証済＋追記なしのみ） | `conflict` 維持 | stale 競合時のみ `queueRecovery(() => backupExternalRevision(path, B))` を実行（live 控えには触れない: ADR-039 / ADR-040）。退避成功後に純粋な `B` 重複通知のみ保留されている場合の有界再照合も **未決着のまま** この状態で行う |
| `rechecking` | `true` | `false` | **不可（必ず書かずに終える）** | `conflict`（削除先着・再作成検証中は `missing`）維持 | 退避 `CONFLICT`・`mismatch` 観測・重複 `B` 検証での不一致・送信前不一致・削除後変更通知（`removed_then_changed`）を受け、原本へ書かずに最新外部版／実ディスク存否を収束再照会する専用状態 |
| `preparing` | `true` | `true` | 可（送信前検査通過時のみ） | `saving` | `prepareSnapshot()` のみ実行（`keepUnseen()` は実施済み）。競合解消（`resolves != null`）は `checking` / `backing_up` と同じく **`mismatch`（`!sameRevision(notice, B)`）を記録し、`sendWrite` 直前まで維持**する。送信直前に `syncPendingEdit(false)`＋優先順検査（削除 > `conflict` / `mismatch` > 追記）を通過したときだけ `writing` へ進む |
| `writing` | `true` | `true` | 送信中 | `saving` | `saveDocument({ expectedRevision: B, keepExternal: true })`（既存） |
| `verifying` | `true` | `true` | 送信済み | `saving` | 書込後に届いた通知があれば `checkDisk` で再照合（既存、削除を含む `NoticeWindow` を使用） |
| `failed` | `true` | `false` | 不可 | `saving` → `conflict` / `missing` | 書込失敗後の最新盤収束再照会（全失敗種別で**削除優先**を適用。一般 IO エラーおよび `NOT_FOUND` でも単体コードから原本状態を断定せず原本パスを再照会する） |
| `settled` | `false` | `false` | 完了済み | 決着後の状態 | session・Editor へ同期反映済み、live 控えの片付け中（既存） |

設計上の要点（初回独立レビュー指摘 1〜4・第 2 回独立レビュー指摘 1〜3・第 3 回独立レビュー指摘 1 への対応を含む）:

1. **受付時の対象固定と重複押下の合流・失効（指摘 #1・第 3 回レビュー実装確認点）**:
   - バナーの「自分の変更を残す」（`App.tsx:1209` の引数なし `keepMine()`）であっても、**受付時点（`saveChain` 投入前の同期区間）** で次の受付スナップショットを固定する:
     `{ path, loadId, session, conflictEpoch, target: expected ?? incoming?.revision ?? null }`。
     - `conflictEpoch` は `DocumentService` の単調増加カウンタ（既存の `loads` / `ops` / `compareSeq` と同じ世代番号。真偽値フラグではない）で、`incoming` や競合状態・削除状態（`missing`）の更新・文書切替・再読込・閉じる操作のたびに進める。
   - **進行中の二重押下**: 受付時点で `this.flow.phase !== "idle"` なら新しい操作をキューへ積まない。進行中操作の `(path, loadId, session, conflictEpoch, target)` と一致する二重押下は進行中操作の完了へ**合流**（退避 0 回・保存 0 回で同じ結果を返す）し、一致しない呼び出し（`rechecking` 中や世代がずれた呼び出し等）は**即時失効**させる。
   - **実行開始時の再検証**: `saveChain` で順番が来た直後（および `renaming` 待ち・`keepUnseen()` 完了後）に、固定した `(path, loadId, session, conflictEpoch, target)` が現在状態と完全一致することを再検証する。1 回目の退避 `CONFLICT` で `incoming = C`・`conflictEpoch` 更新済みになっていれば、仮に後続タスクがあっても即座に**失効**し、利用者が `C` を確認して選び直すまで退避 0 回・保存 0 回を保証する。
   - **`target === null` の扱い**: 受付時点で確認済み外部版が無い（`incoming === null`）場合は、`checking` で最新外部版を読んで `incoming` に提示するだけに留め、同じクリック内で退避・保存へ進まない。
   - **比べる画面の初回表示と `B'` の整合（PR 2 実装確認点、行 #5〜#7）**: 現行 `readCompare`（`index.ts:1257-1267`）は `contentHash` 差でのみ `incoming` を更新するため、`incoming = B` のまま同一内容・更新時刻違いの `B'` を初めて比較表示すると、完全一致の受付判定だけでは行 #6 を繰り返し得る。PR 2 では初回比較表示時に表示版 `B'` と `incoming`・`conflictEpoch` を整合させ（控え再書込中に届いたより新しい通知は巻き戻さない）、安定した `B'` の再選択で行 #7 へ進めるようにする。

2. **前回未表示本文（`unseen`）の退避順序とデッドロック防止（指摘 #3）**:
   - 既存の `keepUnseen()`（`index.ts:444-455`）は `isUnsettled(this.flow)` が `true` だと退避せず `true` を返すため、`checking` / `backing_up` / `preparing` に入ってから呼ぶと不変条件 I7 を破る。
   - 現行の `enqueueSave`（`index.ts:770-789`）と同じく、**`this.flow` が `idle`（`isUnsettled === false`）のまま、`checking` へ遷移する前**に `await this.queueRecovery(() => this.keepUnseen())` を必須実行する。
   - 失敗時は `idle (conflict)` のまま `NOT_KEPT_MESSAGE` を表示し、`this.unseen` をメモリに保持して次周期で再試行する（外部版退避 0 回・原本保存 0 回）。成功後は受付スナップショットを再検証してから `checking` へ進む。

3. **観測済み不一致の非消去・削除を含む通知観測窓（`NoticeWindow`）・削除後の遅延変更通知無効化と収束再照会・再開可能経路と `rechecking` の分離（指摘 #2・第 2 回レビュー指摘 #1/#2・第 3 回レビュー指摘 #1）**:
   - **不一致の非消去（`sendWrite` 直前まで維持）**: 現行 `noteNotice`（`save-flow.ts:158-161`）は最後の 1 件で `flow.notice` を上書きし、`sameText`（ハッシュ一致のみ）で `verdict: "hold"` を返すため、たとえば `preparing` 中に `B'`（ハッシュ同一・更新時刻違い）通知 → 遅延 `B` 通知が届くと `saveState` は `"saving"` のままで `prepareSnapshot`（`index.ts:868-871`）を通過してしまう。拡張後の `SaveFlow` では **`checking` / `backing_up` / `preparing`（`resolves != null` のとき）のすべてで `target = B` との不一致を 1 度でも観測したことを記録する `mismatch: DiskRevision | null`**（`!sameRevision(revision, B)` で記録し、後続の `B` 通知では決して消さない）を持ち、**`sendWrite` 直前まで観測済み不一致による送信禁止を維持**する。
   - **照会 1 回ごとの通知観測窓（`NoticeWindow` — 削除イベントを含む直和型）**: 単一の最新通知 `notice: DiskRevision | null` だけでは、(a) `documentRevision` が `C` を読取 → 応答前にディスクが `D` になり `D` 通知 → 遅延 `C` 通知で途中の `D` 通知が隠れる問題に加え、(b) **`documentRevision` が `C` を読取（応答待ち）→ 原本が削除され `missing` → 削除前の遅延 `C` 通知が届く**順で、削除が `NoticeWindow` に残らず、しかも現行 `noteNotice`＋`applyExternalChange`（`save-flow.ts:158-161`、`index.ts:1058-1086, 1112-1151`）が `missing` を `conflict` へ戻してしまい、直後に返る削除前読取 `C` が `single(C)` かつ `conflict` 検査を両方通過して採用されてしまう問題がある。そこで `SaveFlow` の保留通知を真偽値フラグを増やさずに次の直和型 **`NoticeWindow`** へ置き換え、削除通知（`noteDelete`）と `missing` 時の `noteNotice` 規則を一体で規定する:
     `type NoticeWindow = { kind: "none" } | { kind: "single"; revision: DiskRevision } | { kind: "multiple"; latest: DiskRevision } | { kind: "removed" } | { kind: "removed_then_changed"; latest: DiskRevision }`
     - 照会開始前に `takeNotice` で `{ kind: "none" }` へ戻す（`mismatch` は消さない）。`failWrite` は `writing` 中に観測した `NoticeWindow`（特に `removed` / `removed_then_changed` および保留版通知）を勝手に捨てず `failed` へ引き継ぎ、`failed` 側で削除優先検査・`takeNotice` を行う。
     - **削除通知（`noteDelete`）の記録**: `isNoting` 中に外部削除通知（`handleExternalDelete`）が届いたときは、`session.saveState = "missing"`・`incoming = null`・`conflictEpoch` 更新と同時に、`NoticeWindow` を必ず **`{ kind: "removed" }`** へ遷移させる（既存の `none` / `single` / `multiple` / `removed_then_changed` のいずれからも `removed` へ上書き）。
     - **変更通知（`noteNotice`）の遷移と `missing` の単独解除禁止**:
       - `none → single(rev)`、`single(r)` で `sameRevision(r, rev)` なら `single(r)` 維持、`single(r)` で `!sameRevision(r, rev)` なら **`multiple(rev)`**、`multiple` は後続通知でも **`multiple(rev)` のまま維持**（途中の `D` 観測を遅延 `C` 通知で消さない）。
       - **`removed` または `removed_then_changed` に後続の変更通知 `rev` が届いても、決して `single(rev)` や `multiple(rev)` へ戻さず必ず `{ kind: "removed_then_changed"; latest: rev }` を維持する**（同一操作・同一照会中に観測した削除を遅延 `C` 通知で消せない）。
       - **最重要規則（`missing` 状態での変更通知単独解除の禁止）**: `session.saveState === "missing"`（`known.missing === true`）のあいだに外部変更通知 `rev` が届いた場合、**`noteNotice` は決して `verdict: "external"` を返さない**。`isNoting(flow)` 中は **`verdict: "hold"`** として `applyExternalChange` を呼ばず `session.saveState === "missing"` を維持し、決着・再照会（削除後の新規 `documentRevision`）へ委ねる。`flow.phase === "idle"` の `idle (missing)` 中は **`verdict: "recheck"`** とし、通知単体で `missing` を解除せず、開始時点の `conflictEpoch` を固定した新規 `documentRevision(path)` が非 `NOT_FOUND` の `now` を返し、かつ待機中に新たな削除（`conflictEpoch` 変化）が無かったときに限り実ディスク再作成として `idle (conflict)`（`incoming = now`）へ遷移する（`NOT_FOUND`・読取失敗・新規削除割り込みなら `idle (missing)`・`incoming = null` を維持）。
     - `verifying`（`checkDisk`）も拡張 `NoticeWindow` を使い、`removed` なら `missing` 優先、`removed_then_changed` なら削除後の新規 `documentRevision` で実ディスク存否を確認したうえで `settleWrite` へ渡す（読取失敗時は `missing` を維持；非削除時の読取失敗は `unknown`、`single` は `revision`、`multiple` は `latest`）。
   - **3 経路の明確な分離**:
     1. 退避が `CONFLICT` を返した場合 → 削除先着（`removed`）が無ければ **`rechecking`** へ遷移（書込不可。仮にその後ディスクが `B` へ戻っても保存へ戻らない。`removed_then_changed` なら `missing` 維持のまま `rechecking` で削除後の実ディスク存否を確認）。
     2. `checking` / `backing_up` / `preparing`（`sendWrite` 直前まで）に `mismatch`（`C` または更新時刻等の異なる `B'`）を観測した場合 → 後続で `B` と全属性一致する通知が届いても `mismatch` は消えず、削除先着が無ければ **`rechecking`** へ遷移（書込不可）。
     3. 退避が成功し `mismatch === null`・追記なし（`!edited`）・削除なし（`current.saveState !== "missing"` かつ `window` が `removed` / `removed_then_changed` ではない）で、かつ純粋な `B` の重複通知（`window = single(B)`）だけが保留されている場合 → **`backing_up`（`isUnsettled = true` の未決着のまま）** で有界再照合（最大 `MAX_RECHECK = 3` 回）を行う。`sameRevision(now, B)` かつ `window.kind === "none"`（または `single(B)`）かつ `mismatch === null`・削除なし・追記なしで確定したときだけ `preparing` へ進む。`removed` / `NOT_FOUND` なら `idle (missing)`、`removed_then_changed` や不一致（`!sameRevision(now, B)`、`window.kind === "multiple"`、または `mismatch !== null`）なら `rechecking` へ、読取失敗・上限未収束なら確認不能として書かずに `idle (conflict)`（`incoming = null`、`CONFLICT_CHANGED_MESSAGE`、`outcome: "changed"`）へ遷移する。
   - **`rechecking` は必ず書かずに終える（`isUnsettled = false`）**: `rechecking` から `preparing` / `writing` へは構造上遷移しない。これにより `isUnsettled = false` のあいだに `setAside`（破棄して閉じる／再読込）が始まっても、`rechecking` が原本を上書きする競合は起きない。
     - `setAside` が先に確定（`finishClose` / `finishReload`）すれば、`rechecking` 完了時に `sessionFor(key)` が不一致となり古い競合を復活させない。
     - `rechecking` が `setAside` の `commit` 前に完了して `session`（`incoming = C`）を更新すれば、`setAside` の `unchanged()` が `false` を返して破棄・再読込を中止し、退避後の中止であれば `finally` の `writeLatest` で live 控えの復元を試みる（旧 `B` への破棄・再読込を `C` へ誤適用しない）。
   - **収束再照会規則（遅延 `B` 通知による巻き戻し・遅延 `C` 通知による `D` 隠蔽・削除後遅延 `C` 通知による旧読取採用の 3 つをすべて防止）**: 従来の `takeNotice ?? read ?? priorNotice` を廃止し、`rechecking` および `failed` では次の規則を採る:
     1. `failed` 突入時は（特に行 #46 `EXTERNAL_NOT_KEPT` / `EXTERNAL_TOO_LARGE` の保留版通知なし経路を含め）**最初に削除優先を検査**する。`current.saveState === "missing"` かつ `window.kind` が `none` または `removed` なら `incoming = B` に戻さず即 `idle (missing)`（`incoming = null`、`M'` 保持、追加保存 0 回）。`window.kind === "removed_then_changed"` なら `missing` 維持のまま下記 2〜5 の削除後新規照会へ進む。照会ループでは毎回 `takeNotice` で `NoticeWindow` を `{ kind: "none" }` へ戻してから `documentRevision(path)` を呼ぶ（最大 `MAX_RECHECK = 3` 回）。
     2. **`NOT_FOUND` の扱い**: `documentRevision(path)` が `NOT_FOUND` を返したとき、照会中の `window` が `none` または `removed` なら即 **`idle (missing)`**（`incoming = null`、`conflictEpoch` 更新、`M'` 保持、追加保存 0 回）。照会中に変更通知（`single` / `multiple` / `removed_then_changed`）が届いていれば、`session.saveState = "missing"`（`incoming = null`）を保ったまま残り回数の範囲で新規 `documentRevision(path)` を再実行し（遅延 `C` 通知なら次の `NOT_FOUND` で `missing` 確定；直後の実再作成 `E` のみ新規照会で `E` を確認）、上限到達・読取失敗時は `idle (missing)` を維持する。
     3. **読取成功 `now` の確定条件（削除前読取の無効化）**: 読取成功 `now` のあと、読取中に届いた `window = takeNotice` を確認する。**`now` を確定採用できるのは、`window.kind === "none"` または（`window.kind === "single"` かつ `sameRevision(window.revision, now)`）のときだけ**。
        - **`window.kind === "removed"`**: 照会中に削除が発生し後続変更通知もないため、**削除前に開始した読取結果 `now` を必ず無効化**し、即 **`idle (missing)`**（`incoming = null`、`M'` 保持、追加保存 0 回）で確定する。
        - **`window.kind === "removed_then_changed"`**: 照会中に削除が発生し、その後に変更通知（削除前の遅延 `C` 通知か、削除後の実再作成 `E` 通知）が届いているため、**削除前に開始した読取結果 `now` を必ず無効化**する。`session.saveState === "missing"` を維持したまま、残り回数の範囲で**削除後に開始した新規 `documentRevision(path)`** を実行する（遅延 `C` 通知ならディスクに実在しないため `NOT_FOUND` で `idle (missing)` 確定；本当に再作成された `E` なら、削除後に開始した新規照会が非 `NOT_FOUND` の `now = E` で収束したときに限り `idle (conflict)`・`incoming = E` へ遷移する）。
        - **`window.kind === "multiple"`（例: `D` 通知 → 遅延 `C` 通知）または `window.kind === "single"` かつ `!sameRevision(window.revision, now)`**: `now` を採用せず再照会を繰り返す（遅延 `B` なら `C` へ、新版 `D` 後に遅延 `C` が届いても `D` へ収束）。
     4. **読取エラーまたは上限回数（3 回）未収束時の扱い（削除優先の維持）**: 読取エラー（IO / 権限等）または上限 3 回で収束しない場合、**すでに `current.saveState === "missing"`（削除観測済みで、削除後に開始した新規照会による実ディスク存在確認が成立していない）なら `missing` を解除せず `idle (missing)`（`incoming = null`、`M'` 保持、追加保存 0 回）を維持する**。削除を観測していない場合のみ確認不能とし、古い `incoming = B` や未確認の通知を採用せず **`incoming = null`** へクリアして `idle (conflict)`（`CONFLICT_CHANGED_MESSAGE`、`outcome: "changed"`、再選択まで保存 0 回）とする。
     5. **結果反映時（`syncPendingEdit` と `missing` 優先の最終防壁）**: 反映時は**まず `syncPendingEdit(false)` を呼んで未同期 IME 入力（`markPendingEdit`、`index.ts:264-312`）を `session.text` へ取り込み控えを予約**したうえで最新 `current` を読む。
        - 削除前に開始した読取結果や、削除観測後に新規の非 `NOT_FOUND` 収束照会を経ていない `current.saveState === "missing"` では、決して `missing` を `conflict` へ戻さず **`idle (missing)`（`incoming = null`、`M'` 保持、`writeLatest`、追加保存 0 回）** を維持する。
        - `missing` から `idle (conflict)` へ遷移できるのは、**削除観測のあとに開始した新規 `documentRevision(path)` が非 `NOT_FOUND` の `now` を返し、その照会中に新たな削除・不一致・複数版通知が無く収束したときだけ**（実ディスク再作成の確証あり）。その場合も `...current` で最新 `M'` を保持したまま `incoming = now`・`conflictEpoch` を更新し `writeLatest` を実行する（追加保存 0 回）。
   - **明示的な結果返却**: `keepMine(expected?)` は内部遷移結果として `"resolved" | "changed" | "unresolved"` を返す。これにより、`CONFLICT` や `mismatch` 後に内容ハッシュが偶然 `B` と同じ `B'`／`B` へ戻った場合でも、`decideConflict(B, "mine")` が確実に `outcome: "changed"` を返して比べる画面を再確認させる。

4. **送信前追記と外部変化が重なった際の優先順、および送信後追記との分離（第 2 回レビュー指摘 #2・第 3 回レビュー指摘 #1・#104 / #105 境界）**:
   - **送信前の共通前処理と 4 段階優先順（`checking` / `backing_up` / `preparing` の `sendWrite` 直前まで）**:
     競合解消（`resolves != null`）で送信前の各判定点（`checking` 応答後、`backing_up` 応答後、`preparing` の `prepareSnapshot` 完了後＝`sendWrite` 直前）に到達したときは、**必ず先に `syncPendingEdit(false)` を呼んで未同期の IME 入力 `M'` を `session.text` へ同期し控えを予約**し（`edited = current.text !== shown`）、次の 1〜4 の優先順で一意に遷移先を決める（いずれかに該当すれば `sendWrite` せず原本未書込）:
     1. **第 1 優先 — 原本の外部削除（`missing`）**: 削除通知先着（`current.saveState === "missing"` または `window.kind === "removed"` / `"removed_then_changed"`）または原本欠落が確定した `NOT_FOUND`（後述 §2.5）→ 追記 `M'`・`CONFLICT`・`mismatch`・**削除後の遅延変更通知**が重なっても `missing` を最優先し、削除前の読取結果や変更通知単体で `missing` を解除しない。後続変更通知が無ければ即 **`idle (missing)`**（`M'` 保持＋`writeLatest`、`incoming = null`、`conflictEpoch` 更新、追加保存 0 回）。削除後に変更通知が届いた（`window.kind === "removed_then_changed"`）場合は、`session.saveState === "missing"` を保ったまま **`rechecking`** へ遷移して**削除後に開始した新規 `documentRevision(path)`** で実ディスク存否を確認する（遅延 `C` 通知・`NOT_FOUND`・読取失敗・未収束は `idle (missing)` 確定；実ディスク再作成 `E` が収束確認できたときのみ `idle (conflict)`・`incoming = E`、追加保存 0 回）。
     2. **第 2 優先 — 外部変更・再競合（`CONFLICT` / `mismatch` / `now ≠ B`）**: 退避 `CONFLICT`、`checking` / `backing_up` / `preparing` のいずれかで観測済みの `mismatch !== null`（`B' → 遅延 B` を含む）、`current.saveState === "conflict"`（`preparing` 中の外部変更通知）、または `documentRevision` の `now ≠ B` → 追記 `M'` や退避 IO 失敗が重なっていても `aborted_by_edit` で打ち切らず必ず **`rechecking`** へ遷移し、最新外部版（`C` / `D`、確認不能時は `null`、削除時は `missing`）へ収束させる。反映時も `syncPendingEdit(false)`＋`...current`＋`writeLatest` で `M'` を保持し `CONFLICT_CHANGED_MESSAGE`、`outcome: "changed"` を返す（原本未書込）。
     3. **第 3 優先 — 原本確認不能・退避先 IO 失敗（上記 1〜2 が無い場合）**: `checking` の `documentRevision` 失敗、または `backing_up` の退避先失敗（原本 `B` の残存確認済み）→ `M'` を同期保持したまま **`idle (conflict)`**（原本未書込、`writeLatest`、エラー／`NOT_KEPT_MESSAGE`、`outcome: "unresolved"`）。
     4. **第 4 優先 — 純粋な送信前追記のみ（上記 1〜3 がいずれも無く、かつ `edited`）**: **`aborted_by_edit`** で送信中止 → **`idle (conflict)`**（原本未書込、`M'` を Editor に保持＋`writeLatest`、`base = A`、**`incoming = B` 維持は外部変化なしのこの第 4 優先に限る**）。
     ※通常保存（`resolves == null`）の `preparing` は現行どおり送信を継続し追記分を送信後 `dirty` で残す。
   - **送信後（`writing` / `verifying`）**: `saveDocument(M)`（部分決定では組み立て済み本文 `D_decided`）は送信済みのため中止できない。`settleWrite`（`save-flow.ts:205-219`）の優先順（外部削除 `missing` > 照合不一致・確認不能 > 既存競合 `shown` > 部分決定の追記 `edited` > 保存完了 `saved`）に従い、通常 `keepMine`（`composed: false`）の追記のみなら `M'` を `dirty` で残し、部分決定（`composed: true`）の追記のみなら `why = "edited"` 競合として未表示の送信内容 `D_decided` を `unseen` 経由で `recovery/discarded/` へ退避する（退避失敗時はメモリ保持・次周期再試行）。

5. **退避先・一時ファイル由来の `NOT_FOUND` と原本削除の分離、および書込失敗時の置換結果不明（指摘 #4・再レビュー指摘 #3）**:
   - **退避先 `NOT_FOUND` と原本欠落の分離（`backing_up`・Rust/TS 境界）**:
     現行の `backup_external_revision`（`src-tauri/src/settings/mod.rs:153-158, 204-222, 253-269`、`filesystem/atomic.rs:84-98`、`errors.rs:37-40`）では、原本 `B` の読取成功後に退避先（App Data の `recovery/discarded/` や一時ファイル `.tmp`）が `rename` 前に消えても `NativeError::from_io` が **`NOT_FOUND`** を返す。そのためコード `NOT_FOUND` だけで原本削除（`missing`）と断定できない。PR 2 では Rust / TS 双方で二重に分離する:
     1. **Rust 側の発生元分離**: `settings::backup_external_revision` で原本 `doc_path` の `canonicalize` / `read_to_string` でのみ原本パスの `NOT_FOUND` を返し、`store_discarded`（`create_dir_all` / `write_snapshot_at` / `write_atomic`）側の退避先 `NotFound` は原本欠落ではないため `NativeError::IoError` へ変換して返す（原本と退避先をエラー種別で混同しない）。同様に `write_atomic_checked`（`atomic.rs:84-85`）でも一時ファイル `&tmp` 側の `NotFound` を原本欠落の `NOT_FOUND` と混同しない。
     2. **TS 側の原本再照会による防御的確定**: `backing_up` が何らかの経路で `NOT_FOUND` を受け取った場合も、コード単体で即 `missing` にせず **原本パスに対して `documentRevision(path)` で存否・版を収束再照会**する。原本が `NOT_FOUND`（または削除通知先着）なら原本削除確定として **`idle (missing)`**（行 #27）。原本が `B` のまま残っていれば（`sameRevision(now, B)` かつ `mismatch === null`）退避先失敗として **`idle (conflict)`（`incoming = B`、`stale`・`base = A` 維持、`NOT_KEPT_MESSAGE`、保存 0 回、`outcome: "unresolved"`、行 #28）**。原本が `C ≠ B`（`B'` 含む）または `mismatch !== null` なら **`rechecking` 収束**（`incoming = C`／未収束時は `null`、`CONFLICT_CHANGED_MESSAGE`、`outcome: "changed"`、保存 0 回）。原本の `documentRevision` 自体が IO / 権限エラーで読めない場合は確認不能として `idle (conflict)`（`incoming = null`、保存 0 回）。
   - **書込失敗時（`writing → failed`）の `NOT_FOUND` と置換結果不明の扱い**:
     - `EXTERNAL_NOT_KEPT` / `EXTERNAL_TOO_LARGE` は `keep_external_before_overwrite`（`commands/document.rs:62-69, 149-155`）で失敗しているため原本未置換が確定している。
     - これに対し一般 IO / 権限エラーは、履歴記録前の原本読取失敗（`commands/document.rs:144`、この場合は履歴に `B` 未記録）でも、`write_atomic_checked` の `rename` 成功後の `std::fs::metadata` 失敗（`atomic.rs:98`、`file-lifecycle.md:104`）でも返り得る。同様に `NOT_FOUND` も、置換前の原本削除だけでなく一時ファイル消失（`atomic.rs:84-85`）や `rename` 成功後の `metadata` 時点の削除（`atomic.rs:98`＝未置換の証拠にならない）でも返り得る。
     - したがって **`failed` では一般 IO エラーでも `NOT_FOUND` でも単体コードから原本未変更・`B` 残存・原本削除を断定せず、必ず原本パスを `documentRevision` で収束再照会**し、実ディスクの状態（`NOT_FOUND` または削除通知先着なら `missing`、読めたら `now`、読めない・未収束なら `incoming = null`）を反映する（再選択まで保存 0 回）。

---

### 3. 状態遷移表（全 50 行）

記号の定義:

- **`M`**: 受付時点で画面に出ていた原稿（`session.text`。受付前の未同期 IME 入力は `syncPendingEdit` で取り込む。途中の追加入力後は **`M'`**）
- **`A`**: `M` の基準版（`session.revision`。古い控えでは原本より古い `base` で、保存成功まで変えない）
- **`B`**: 受付時に固定した確認済み外部版（バナーは受付時の `incoming.revision`、比べる画面は `expected = B`）
- **`C` / `D`**: `B` のあとにエディタ外でディスクに書かれた新しい外部版（通知あり・遅延／通知なしを含む）
- **`B'`**: `B → C → B'` のように内容ハッシュが `B` と同じで更新時刻等が異なる再変更版
- **`D_decided`**: 部分決定（`composed: true`）で組み立てて原本へ送信した本文（画面の原稿 `M`／追記後 `M'` とは区別する）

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
| 12 | `idle (conflict)` / `idle (missing)` | 外部変更通知 `C`（watcher）／外部削除通知（watcher） | `idle (conflict)` の変更は `idle (conflict)`（`incoming = C`、`conflictEpoch` 更新）、削除は `idle (missing)`（`incoming = null`、`conflictEpoch` 更新、autosave 抑止）。**`idle (missing)` へ遷移したあとに遅延 `C` 通知が届いても通知単体では `missing` を解除せず（`verdict: "recheck"`）新規 `documentRevision(path)` で実ディスク存否を確認**し、`NOT_FOUND`・エラー・新規削除割り込みなら `idle (missing)` 維持、非 `NOT_FOUND` の実在確認時のみ `idle (conflict)`（`incoming = now`） | **M**: Editor ＋ live 控え（`base = A`）。**外部版**: 変更・実再作成時はディスクに最新外部版／削除時はエディタ外で削除済み（Quiet は原本未変更） |
| 13 | `checking` | `target = B` で `documentRevision` が `B` と一致（`stale` あり、通知・不一致・編集・削除なし） | `backing_up`（`backupExternalRevision(path, B)` を開始） | **M**: Editor ＋ live 控え（`base = A`）。**外部版**: ディスクに `B`（未変更） |
| 14 | `checking` | `target = B` で `documentRevision` が `B` と一致（`stale` なし、通知・不一致・編集・削除なし） | `preparing`（`backupExternalRevision` を経ず同一 `saveChain` 内で `performSave(B, keepExternal: true)` へ） | **M**: Editor ＋ live 控え（`base = A`）。**外部版**: ディスクに `B`（未変更） |
| 15 | `checking` | `target = B` で `documentRevision` が `B` と一致したが、照合中に純粋な `B` 重複通知（`window = single(B)` かつ `mismatch === null`、追記なし）が届いた | `checking`（`isUnsettled = true` のまま）で有界再照合（最大 3 回）。`sameRevision(now, B)` かつ `window = none` / `single(B)` かつ `mismatch === null`・追記なしで確定すれば `backing_up`／`preparing` へ。不一致・`multiple`・`mismatch` なら `rechecking`、読取失敗／未収束なら書かずに `idle (conflict)`（`incoming = null`、`outcome: "changed"`） | **M**: Editor ＋ live 控え（`base = A`）。**外部版**: ディスクに `B`（または最新外部版。確認不能時は未上書き） |
| 16 | `checking` | `target = null` で現在版 `C` を読んだ、または `target = B` で `C ≠ B`（`B'` 含む）を読んだ（監視通知遅延を含む） | `window` と食い違いまたは `multiple` があれば `rechecking` 経由で収束させ、反映前に `syncPendingEdit(false)` で未同期入力を取り込み、`idle (conflict)`（`incoming`・`conflictEpoch` 更新、確認／再競合メッセージ、`outcome: "changed"`。同一操作では書込しない） | **M（追記あれば M'）**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版**: ディスクに `C`（未上書き、差分確認・再選択可） |
| 17 | `checking` | `documentRevision` が `NOT_FOUND` を返す（または照合中に外部削除通知が届く。削除後の遅延 `C` 通知・追記重複を含む） | §2.4 第 1 優先: `syncPendingEdit(false)` で最新入力を取り込み、削除後の変更通知が無ければ即 **`idle (missing)`**（`saveState = "missing"`、`incoming = null`、`conflictEpoch` 更新、原本未書込）。削除後に変更通知が重なった場合（`removed_then_changed`）も通知単体で `missing` を解除せず削除前読取を無効化し、`missing` 維持のまま `rechecking` で削除後の新規 `documentRevision` により実ディスク存否を確認（遅延 `C` は `idle (missing)`、実再作成のみ `idle (conflict)`、追加保存 0 回） | **M（追記あれば M'）**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版**: エディタ外で削除済み（実再作成確認時のみディスクの新規版） |
| 18 | `checking` | `documentRevision` が IO / 権限エラー等で失敗（確認不能、削除・`mismatch` なし） | `syncPendingEdit(false)` で最新入力を取り込み、`idle (conflict)`（上書きせず競合維持、確認不能メッセージ表示、`outcome: "unresolved"`。`mismatch` 重複時は第 2 優先で `rechecking`） | **M（追記あれば M'）**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版**: ディスクの最新外部版（Quiet は未上書き） |
| 19 | `checking` | 照合中に `mismatch`（`C` または `B'`、`!sameRevision(notice, B)`）が届く（後続で遅延 `B` 通知や追記 `M → M'` が重なった場合も含む） | `checking` 継続（`noteNotice` が `mismatch` に記録し後続 `B` 通知でも消さない）→ 応答後に `syncPendingEdit(false)` で最新入力を同期し、削除なら第 1 優先 `missing`、そうでなければ書込・`aborted_by_edit` へ進まず第 2 優先の **`rechecking`** へ遷移 | **M（追記あれば M'）**: Editor ＋ live 控え予約（`base = A`）。**外部版**: ディスクに最新外部版（原本未上書き） |
| 20 | `checking` | 照合中に IME 入力／本文編集（`M → M'`）が入る（**外部削除・`mismatch`・`now ≠ B`・読取失敗なし**）【**送信前・#105 境界**】 | §2.4 第 4 優先: `syncPendingEdit(false)` で `M'` 同期＋控え予約し **`aborted_by_edit` で保存中止** → `idle (conflict)`（原本未書込、`incoming = B` 維持。**#104**: 0 損失保持・複合時は第 1〜3 優先が先 / **#105**: 中止通知と再試行案内） | **M'**: Editor（メモリ）に最新 `M'` ＋ `writeLatest`（完了前クラッシュ復旧は直近永続化済みの `M` まで、`base = A`）。**外部版**: ディスクに `B`（未変更） |
| 21 | `checking` | 照合中に二重クリック（`keepMine` 再押下） | 同一 `(path, loadId, session, conflictEpoch, target)` なら進行中操作へ**合流**（新規退避・保存 0 回）、異なれば**即時失効** | **M**: Editor ＋ live 控え（`base = A`）。**外部版**: ディスクに `B`（未変更） |
| 22 | `checking` | 照合中に閉じる／破棄して閉じる（`close(discard)`）／再読込（`reloadFromDisk`）／文書切替 | `checking` 継続（`isUnsettled = true` のため `setAside` は `queueRecovery` の外で決着を待機し、決着後の最新 `session` で `unchanged()` 再判定） | **M**: Editor ＋ live 控え（`base = A`）。**外部版**: ディスクに `B`（未変更） |
| 23 | `backing_up` | 退避成功（`window = none` かつ `mismatch === null`、編集・削除なし） | `preparing`（同一 `saveChain` 内で `B` を `expectedRevision` として `performSave(keepExternal: true)` へ） | **M**: Editor ＋ live 控え（`base = A`、live には触れない）。**外部版 `B`**: ディスク ＋ `recovery/discarded/` |
| 24 | `backing_up` | 退避成功後、`mismatch === null`・追記なし（`!edited`）・削除なし、かつ純粋な `B` 重複通知（`window = single(B)`）のみ保留されている | **`backing_up`（未決着 `isUnsettled = true` のまま）** で有界再照合（最大 3 回）。`sameRevision(now, B)` かつ `window = none` / `single(B)` かつ `mismatch === null`・削除なし・追記なしで確定すれば `preparing` へ。`NOT_FOUND` / `removed` は `idle (missing)`、`removed_then_changed`・不一致・`multiple`・`mismatch` なら **`rechecking`**（`removed_then_changed` は `missing` 維持のまま削除後新規照会）、読取失敗／未収束は書かずに `idle (conflict)`（`incoming = null`、`outcome: "changed"`） | **M**: Editor ＋ live 控え（`base = A`）。**外部版**: ディスクに `B`（または最新外部版）＋ `recovery/discarded/` に `B`（未決着のため `setAside` と競合しない） |
| 25 | `backing_up` | 退避直前・退避中に外部版が `B → C` へ更新され `CONFLICT` が返る（**#104 主経路・監視通知遅延・未同期 IME 追記 `M → M'` 重複を含む**） | `syncPendingEdit(false)` で `M'` を同期＋控え予約し、削除先着（`missing` / `removed`）なら第 1 優先 `idle (missing)`（`removed_then_changed` は `missing` 維持のまま `rechecking` で削除後新規照会）、そうでなければ追記があっても第 2 優先で **`rechecking`** へ遷移（一般退避失敗や `aborted_by_edit` に潰さない。仮にその後ディスクが `B` に戻っても保存へ戻らない） | **M（追記あれば M'）**: Editor ＋ live 控え予約（`base = A`、`rechecking` 完了時に `writeLatest`）。**外部版 `C`**: ディスクに `C`（原本未上書き） |
| 26 | `backing_up` | 退避中に `mismatch`（`C` または `B'`、`!sameRevision(notice, B)`）を観測する（退避の成否・遅延 `B` 通知・追記 `M → M'` の有無を問わず `mismatch` は消さない） | `syncPendingEdit(false)` で `M'` を同期＋控え予約し、削除先着なら第 1 優先（`removed` は即 `idle (missing)`、`removed_then_changed` は `missing` 維持のまま `rechecking` で削除後新規照会）、そうでなければ第 2 優先で **`rechecking`** へ遷移（書込・`aborted_by_edit`・退避失敗へ落とさず最新ディスク版を収束再照会） | **M（追記あれば M'）**: Editor ＋ live 控え予約（`base = A`）。**外部版**: ディスクに最新外部版（退避が先に済んでいれば `B` も `recovery/discarded/` に残る） |
| 27 | `backing_up` | 退避直前・退避中に**原本が外部削除**された（外部削除通知先着、または原本由来の `NOT_FOUND` を受け TS 側の原本 `documentRevision(path)` 再照会でも `NOT_FOUND` を確認。削除後の遅延 `C` 通知・追記 `M → M'` 重複を含む） | §2.4 第 1 優先: `syncPendingEdit(false)` で `M'` を同期し、後続変更通知が無ければ即 **`idle (missing)`**（退避先 `NOT_FOUND` と混同せず原本欠落を確定した上で `NOT_KEPT_MESSAGE` へ誤分類しない、`incoming = null`、`conflictEpoch` 更新、原本未書込）。削除後に変更通知が重なった場合（`removed_then_changed`）も通知単体で `missing` を解除せず、`missing` 維持のまま `rechecking` で削除後の新規 `documentRevision` により実ディスク存否を確認（遅延 `C` は `idle (missing)`、実再作成のみ `idle (conflict)`、追加保存 0 回） | **M（追記あれば M'）**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版**: エディタ外で削除済み（退避が先に済んでいれば `B` は `recovery/discarded/` にも残る；実再作成確認時のみディスクの新規版） |
| 28 | `backing_up` | 退避先側の失敗（`IO_ERROR` / `PERMISSION_DENIED` / `UNSUPPORTED_ENCODING` / `OUT_OF_SCOPE`、および**退避先ディレクトリ／App Data `recovery/discarded/`・一時ファイル由来の `NOT_FOUND` で原本 `B` が残存している場合**。`mismatch === null`） | Rust は退避先 `NotFound` を `IO_ERROR` 化し、TS も `NOT_FOUND` 時は原本 `documentRevision(path)` で存否を再確認。原本 `B` 残存なら §2.4 第 3 優先で `syncPendingEdit(false)` 後に **`idle (conflict)`**（上書き中止、`incoming = B`・`stale`・`base = A` 維持、`NOT_KEPT_MESSAGE` 表示、保存 0 回、`outcome: "unresolved"`）。※再照会で `C ≠ B` なら第 2 優先 `rechecking`、原本読取不能なら `incoming = null` で保存 0 回 | **M（追記あれば M'）**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版 `B`**: ディスクに `B`（原本未上書き） |
| 29 | `backing_up` | 退避中に IME 入力／本文編集（`M → M'`）が入る（**原本削除・`CONFLICT`・`mismatch`・退避失敗なし**）【**送信前・#105 境界**】 | §2.4 第 4 優先: `syncPendingEdit(false)` で `M'` 同期＋控え予約し **`aborted_by_edit` で保存中止** → `idle (conflict)`（原本未書込、`incoming = B` 維持。**#104**: 0 損失保持・複合時は第 1〜3 優先が先 / **#105**: 中止通知・再試行案内・同一版 `B` の重複退避抑止） | **M'**: Editor（メモリ）に最新 `M'` ＋ `writeLatest`（退避が `recoveryChain` 占有中に停止した場合のクラッシュ復旧は直近永続化済みの `M` まで、`base = A`）。**外部版 `B`**: ディスクに `B`（退避完了済みなら `recovery/discarded/` にも `B`） |
| 30 | `backing_up` | 退避中に二重クリック（`keepMine` 再押下） | 同一 `(path, loadId, session, conflictEpoch, target)` なら進行中操作へ**合流**（1 回目が `CONFLICT` → `C` でも 2 回目は `C` を上書きせず保存 0 回）、異なれば**即時失効** | **M**: Editor ＋ live 控え（`base = A`）。**外部版**: ディスクに `B`（または `C`、未上書き） |
| 31 | `backing_up` | 退避中に閉じる／破棄して閉じる（`close(discard)`）／再読込（`reloadFromDisk`）／差分確認 | `backing_up` 継続（`isUnsettled = true` のため `setAside` は `queueRecovery` の外で決着を待機し、決着後の最新 `session` で `unchanged()` 再判定） | **M**: Editor ＋ live 控え（`base = A`）。**外部版 `B`**: ディスクに `B` |
| 32 | `backing_up` | 退避中・退避直後にアプリがクラッシュ／強制終了する | プロセス停止（再起動時は `open()` が live 控えの有無・本文一致・`base` 照合に従い復元、§4.2） | **M（永続化済み）**: App Data の live 控え（`base = A`、退避は live に触れない。**※`recoveryChain` 占有中に未永続化だった追記 `M'` はクラッシュ復旧の保証外で `M` まで戻る**）。**外部版**: ディスクに `B` / `C`（完了済みなら `recovery/discarded/` にも `B`） |
| 33 | `rechecking` | `documentRevision` が `now`（`C`、`B'`、または `CONFLICT` / `mismatch` 後に戻った `B`）を返し、照会中の `NoticeWindow` が `none`（または `single(p)` で `sameRevision(p, now)`）かつ削除未観測（または削除後に開始した新規照会で実ディスク再作成 `E` を確認） | 反映前に `syncPendingEdit(false)` を実行し、`idle (conflict)`（`...current` で最新原稿を保持しつつ `incoming = now`、`conflictEpoch` 更新、`CONFLICT_CHANGED_MESSAGE`、`stale`・`base = A` 維持、**保存へ戻らず** `outcome: "changed"` で比べる画面を `now` で再生成） | **M（追記あれば M'）**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版**: ディスクに `now`（未上書き、差分確認・再選択可） |
| 34 | `rechecking` | `documentRevision` 照会中の `NoticeWindow` が **`multiple`（例: `C` 読取の応答前に新版 `D` 通知 → 遅延 `C` 通知）** または `single(pending)` で `!sameRevision(pending, now)`（例: `now = C` に遅延 `B` 通知や新版 `D` 通知） | **`now` を確定せず `rechecking` で再照会**（最大 3 回）。遅延 `B` なら `C` へ、**`D` 通知のあとに遅延 `C` 通知が届いても途中の `D` を隠さず実盤 `D` へ収束**し `idle (conflict)`（`outcome: "changed"`、再選択まで保存 0 回） | **M（追記あれば M'）**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版**: ディスクに最新 `C` / `D`（`incoming` は実ディスクと一致） |
| 35 | `rechecking` | `documentRevision` が IO / 権限エラー等で失敗、または再照会が上限回数（3 回）で収束しない（複数版通知・削除後の遅延通知継続等による確認不能） | 反映前に `syncPendingEdit(false)` を実行。**すでに `current.saveState === "missing"`（削除観測済みで削除後の実在確認なし）なら `missing` を解除せず `idle (missing)`（`incoming = null`、`M'` 保持、追加保存 0 回）を維持**。非削除時のみ `idle (conflict)`（**古い `incoming = B` や未確認版を残さず `incoming = null` へクリア**、`conflictEpoch` 更新、`CONFLICT_CHANGED_MESSAGE`、`outcome: "changed"`。再選択まで保存 0 回） | **M（追記あれば M'）**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版**: 削除観測時はエディタ外で削除済み（未確認）／非削除時はディスクの最新外部版（Quiet は未上書き） |
| 36 | `rechecking` | `documentRevision` が `NOT_FOUND` を返す | 反映前に `syncPendingEdit(false)` を実行。照会中 `window` が `none` / `removed` なら即 **`idle (missing)`**（`saveState = "missing"`、`incoming = null`、`conflictEpoch` 更新、比べる画面は自動終了）。変更通知が重なった場合は `missing` 維持のまま残り回数で新規照会し、遅延 `C` なら次の `NOT_FOUND`（または上限）で `idle (missing)` 確定、直後の実再作成 `E` のみ新規照会で `idle (conflict)`（追加保存 0 回） | **M（追記あれば M'）**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版**: エディタ外で削除済み（実再作成確認時のみディスクの新規版） |
| 37 | `rechecking` | 照会中（原本 `C` の読取が進行中）に外部削除通知（`handleExternalDelete`）が届き `session.saveState === "missing"`・`window = removed` になったあと、そのまままたは**削除前の遅延 `C` 通知／削除後の実再作成 `E` 通知が重なり（`window = removed_then_changed`）**、削除前に開始した `documentRevision` 応答 `C` が返る | **削除後の変更通知は `noteNotice` が `verdict = "hold"`（`applyExternalChange` 非呼出）で `missing` を維持し、`window` も `removed` / `removed_then_changed` を保持して削除前読取 `C` を必ず無効化する**。`syncPendingEdit(false)` 後に: (1) `window = removed` なら即 **`idle (missing)`**（`incoming = null`、`M'` 保持、`writeLatest`、追加保存 0 回）。(2) `window = removed_then_changed` なら `missing` 維持のまま**削除後に開始した新規 `documentRevision(path)`**（最大 3 回）で実ディスク存否を確認し、遅延 `C` 通知（`NOT_FOUND`・読取エラー・上限未収束）なら **`idle (missing)`**（`incoming = null`、`M'` 保持、追加保存 0 回）、実際にディスクへ再作成された `E` が削除後の新規照会で収束したときだけ **`idle (conflict)`**（`incoming = E`、`conflictEpoch` 更新、`outcome: "changed"`、追加保存 0 回） | **M（追記あれば M'）**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版**: 削除継続時はエディタ外で削除済み（`incoming = null`、原本未上書き）；実再作成確認時のみディスクに新規 `E`（`incoming = E`、原本未上書き） |
| 38 | `rechecking` | 照会中に IME 入力（未同期の `markPendingEdit` を含む）／本文編集（`M → M'`）が入り、その後 `documentRevision` 応答が返る（**照会中の外部削除通知＋遅延 `C` 通知との複合を含む**） | 反映前に **`syncPendingEdit(false)` で未同期入力 `M'` を `session.text` へ取り込み控えを予約**したうえで、削除優先規則（行 #37）を先に適用する。削除観測済みで削除後の新規照会による実在確認が無い場合（`removed`、または `removed_then_changed` で削除後の新規照会が `NOT_FOUND`／エラー／未収束）は **`idle (missing)`（`incoming = null`、`M'` 保持、`writeLatest`、追加保存 0 回）を維持し、遅延 `C` 通知や削除前読取 `C` で `conflict` へ戻さない**。非削除（または削除後の新規照会で実再作成 `E` を収束確認）のときだけ `...current` で最新 `M'` を保持しつつ `incoming` と `CONFLICT_CHANGED_MESSAGE` を反映 → `idle (conflict)`（`base = A` 維持、旧 `M` で上書きしない） | **M'**: Editor（メモリ）＋ `session.text` に最新 `M'` ＋ `writeLatest`（完了前クラッシュ復旧は直近永続化済みの `M` まで）。**外部版**: 削除確定時はエディタ外で削除済み（`incoming = null`）；非削除・実再作成確認時はディスクに最新 `C` / `D` / `E`（確認不能時は `null`） |
| 39 | `rechecking` | 照会中に破棄して閉じる（`close(discard)`）または再読込（`reloadFromDisk`）が **`rechecking` 完了前に確定（commit）** する | `idle (closed)` または `idle (clean)`（`loadId` 更新／`session = null` により `sessionFor(key)` 不一致となり古い競合を復活させない。書込不可のため原本も触らない） | **M**: `recovery/discarded/` へ退避済み。**外部版**: ディスクに最新外部版（再読込時は Editor にも反映） |
| 40 | `rechecking` | 照会中に `setAside`（破棄して閉じる／再読込）が始まり、`commit` 前に `rechecking` が完了して `session`（`incoming = C`）を更新する | `idle (conflict)`（`rechecking` は書込不可で `session` 参照を更新 → `setAside` の `unchanged()` が `false` となり破棄／再読込を中止。退避前の中止 `index.ts:548,551` なら退避せず終了、退避後の中止 `index.ts:559,564` なら `finally` の `writeLatest` で live 控え復元を試みる） | **M**: Editor ＋ live 控え（退避前中止時は live のみ・`discarded/` 写しなし；退避後中止時は `discarded/` に写しあり、かつ `writeLatest` 成功で live 復元／失敗時は警告＋次周期再予約までメモリと `discarded/` のみ、ADR-040）。**外部版**: ディスクに `C`（旧 `B` 前提の破棄・再読込を `C` へ誤適用しない） |
| 41 | `rechecking` | 照会中に二重クリック（`keepMine` 再押下） | `rechecking` 継続（`flow.phase !== "idle"` のため新規開始せず即時失効。退避 0 回・保存 0 回） | **M**: Editor ＋ live 控え（`base = A`）。**外部版**: ディスクに最新外部版（未上書き） |
| 42 | `preparing` | `prepareSnapshot` 待ち中（`sendWrite` 直前まで）に外部変更 `C`・ハッシュ同一の `B'`（後続の遅延 `B` 通知による `verdict = "hold"` 含む）・外部削除通知（および削除後の遅延 `C` 通知）が届く（追記 `M → M'` 重複を含む） | `sendWrite` 直前検査で `syncPendingEdit(false)` を実行し、`ready.saveState` に加え **`flow.mismatch !== null` と `NoticeWindow`（`removed` / `removed_then_changed`）を検査して送信禁止**。削除なら第 1 優先（`removed` は即 `idle (missing)`、`removed_then_changed` は `missing` 維持のまま `rechecking` で削除後新規照会）、`conflict` または `mismatch` なら第 2 優先で **`rechecking`** へ遷移（原本未書込、`writeLatest` 実行） | **M（追記あれば M'）**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版**: ディスクに `C` / `B'`（削除時は外で削除済み。stale 時は `recovery/discarded/` に `B`） |
| 43 | `preparing` | `prepareSnapshot` 待ち中（`sendWrite` 直前まで）に IME 入力／本文編集（`M → M'`）が入る（**外部削除・`conflict`・`mismatch` なし**）【**送信前・#105 境界**】 | 競合解消（`resolves != null`）は §2.4 第 4 優先: `sendWrite` 直前に `syncPendingEdit(false)` で `M'` を同期し **`aborted_by_edit` で送信中止** → `idle (conflict)`（原本未書込、`base = A`、**`incoming = B` 維持は外部変化なしのこのケースのみ**。複合時は第 1〜2 優先で `missing` / `rechecking`）。※通常保存（`resolves == null`）は現行どおり送信し送信後に `dirty` で残す | **M'**: Editor（メモリ）に最新 `M'` ＋ `writeLatest`（完了前クラッシュ復旧は直近永続化済みの `M` まで、`base = A`）。**外部版 `B`**: ディスクに `B`（stale 時は `recovery/discarded/` にも `B`） |
| 44 | `writing` | `saveDocument(expected = B, keepExternal: true)` 成功（通知・追記なし） | `verifying` → `settled` → `idle (clean)`（`stale = null`、`revision = written`、`clearSaved` で live 控え削除） | **M**: ディスク ＋ Editor（保存済み）。**外部版 `B`**: 変更履歴 `history/` (`external`)（stale 時は `recovery/discarded/` にも `B`）。※最終照合〜`rename` 間の極小窓の外部変更は §4 の原子性境界により検出保証外 |
| 45 | `writing` | 退避完了後・最終照合前に外部版が `B → C` へ変わり、Rust が `CONFLICT` を返す（通知遅延・照会中の `D` → 遅延 `C` 通知・**外部削除＋遅延 `C` 通知**を含む） | `failed` → 削除優先＋`NoticeWindow` 収束再照会（行 #37 と同規則: 削除先着時は `missing` 維持、削除後変更通知 `removed_then_changed` は削除前読取を無効化し削除後の新規照会で実ディスク存否を確認；非削除時は遅延 `B` 巻き戻し・遅延 `C` による `D` 隠蔽を防止）→ 削除確定時は **`idle (missing)`**（`incoming = null`、`M'` 保持、追加保存 0 回）、非削除／実再作成収束時は `idle (conflict)`（`incoming = C` / `D` / `E`、未収束・読取失敗なら `null`、`conflictEpoch` 更新、`CONFLICT_CHANGED_MESSAGE`、`stale`・`base = A` 維持、`outcome: "changed"`、保存 0 回） | **M（追記あれば M'）**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版 `B`**: `recovery/discarded/`（stale 時）。**外部版**: 削除時は外で削除済み／非削除・実再作成時はディスクに最新盤（`incoming` は最新盤または `null`） |
| 46 | `writing` | Rust が `EXTERNAL_NOT_KEPT` / `EXTERNAL_TOO_LARGE` を返す（`keep_external_before_overwrite` での失敗＝`write_atomic_checked` 未到達。**保留版通知なしの外部削除先着・削除後の遅延 `C` 通知を含む**） | `failed` → まず `syncPendingEdit(false)` と**削除優先検査**を適用。`current.saveState === "missing"` または `window = removed`（**保留版通知なしを含む**）なら `incoming = B` に戻さず即 **`idle (missing)`**（`incoming = null`、`conflictEpoch` 更新、`M'` 保持、`writeLatest`、追加保存 0 回）。`window = removed_then_changed` なら `missing` 維持のまま削除後の新規 `documentRevision` で実ディスク存否を確認（遅延 `C`・`NOT_FOUND`・未収束は `idle (missing)`、実再作成収束時のみ `idle (conflict)`）。削除が無い場合のみ原本未上書き確定として、保留通知なしなら `idle (conflict)`（`incoming = B`、`notKept: "failed"` / `"too_large"`）、保留通知ありなら `NoticeWindow` 収束再照会（削除優先あり、未収束時 `null`）で競合維持 | **M（追記あれば M'）**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版**: 削除時は外で削除済み（`incoming = null`）／非削除時はディスクに `B` または最新外部版（stale 時は `recovery/discarded/` にも `B`） |
| 47 | `writing` | Rust が一般 IO / 権限エラー等を返す（**置換結果不明**: `keep_external_before_overwrite` の読取失敗 `commands/document.rs:144`、`rename` 前失敗、`rename` 成功後の `std::fs::metadata` 失敗 `atomic.rs:98` のいずれも起こり得る。外部削除＋遅延 `C` 通知重複を含む） | `failed` → 削除優先＋**`B` 残存と断定せず `documentRevision` で `NoticeWindow` 収束再照会**（行 #37 と同規則で削除前読取・遅延 `C` による `missing` 解除を禁止）→ 原本欠落・削除維持なら **`idle (missing)`**（`incoming = null`、`M'` 保持、追加保存 0 回）、非削除または削除後の新規照会で実在収束なら `idle (conflict)`（`incoming = now`＝実ディスク版、`!sameRevision(now, B)` なら再競合文言）、非削除で読取不能／未収束なら `idle (conflict)`（`incoming = null`、エラー文言）。`conflictEpoch` 更新、`save_error` へ落とさず競合維持 | **M（追記あれば M'）**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版**: ディスクに実在する版（`rename` 未実行でも外で `C` へ変更・削除されている場合あり、`rename` 実行済みなら `M` または後続 `C`）。`history/` (`external`) に `B` があるのは `keep_external_before_overwrite` の記録成功時のみ（読取 IO 失敗時は未記録。stale 時は先行完了済みの `recovery/discarded/` に `B` あり） |
| 48 | `writing` | Rust が `NOT_FOUND` を返す（置換前の原本削除だけでなく、`.tmp` 消失 `atomic.rs:84-85` や `rename` 成功後の `metadata` での削除 `atomic.rs:98` も起こり得る＝**未置換の証拠にはならない**。外部削除＋遅延 `C` 通知重複を含む） | `failed` → 削除優先＋**`NOT_FOUND` 単体で原本削除・未置換と断定せず、原本パスを `documentRevision` で `NoticeWindow` 収束再照会**（削除観測後の遅延 `C` 通知や削除前読取で `missing` を解除しない）→ 原本欠落確定（`NOT_FOUND`・`removed`・削除後新規照会での未確認）なら **`idle (missing)`**（`incoming = null`、`conflictEpoch` 更新、`M'` 保持、追加保存 0 回）、非削除で原本残存または削除後の新規照会で実再作成が収束確認された場合のみ `idle (conflict)`（`incoming = now`、再競合または書込失敗として競合維持）、非削除で読取不能・未収束なら `idle (conflict)`（`incoming = null`、保存 0 回） | **M（追記あれば M'）**: Editor ＋ live 控え（`base = A`、`writeLatest`）。**外部版**: 原本欠落確定時は外で削除済み（`rename` 後 `metadata` での `NOT_FOUND` なら置換後削除の可能性あり、`history/` (`external`) に `B` あり）；原本残存・実再作成時はディスクの最新盤。stale 時は `recovery/discarded/` に `B` |
| 49 | `writing` / `verifying` | **送信後**に画面の原稿への追記（`M → M'`）・応答前の外部変更 `C`・確認不能・外部削除（削除後の遅延 `C` 通知を含む）が重なる | `verifying` → `settled` → `idle (dirty / conflict / missing)`（`missing` 中の変更通知は `noteNotice` が `verdict = "hold"` で `missing` を維持し、`removed_then_changed` は `checkDisk` が削除後の新規 `documentRevision` で実ディスク存否を確認。`settleWrite` `save-flow.ts:205-219` の優先順: **外部削除 `missing` > 照合不一致・確認不能 > 既存競合 `shown` > 部分決定の追記 `edited` > 保存完了 `saved`** に従い未確認のまま `clean` にしない。通常 `keepMine`（`composed: false`）の追記のみなら `M'` を `dirty` で残す。部分決定（`composed: true`）で追記のみが重なった場合は `why = "edited"` 競合とし、成功応答後の未表示送信内容 `D_decided` を `unseen` 経由で退避。`clearSaved` は `clean` 確定時のみ） | **画面の最新原稿 `M'`**: Editor ＋ live 控え（`writeLatest`、完了前クラッシュ復旧は直近永続化分まで）。**送信内容（部分決定 `D_decided` vs 通常 `M`）**: 部分決定（`composed: true`）で成功応答を受けた未表示の送信内容 `D_decided` は `unseen` → `recovery/discarded/` 退避（I7、退避失敗時はメモリ `unseen` に保持して次周期再試行。置換後に成功応答が無い場合は現行モデル `save-flow-model.test.ts:507-513` と同様に I7 対象外）。通常保存（`composed: false`）の追記前旧 `M` は `discarded/` 退避を保証しない（`history/` の `after_save` はベストエフォート）。**外部版 `B`**: `history/` (`external`)（stale 時は `recovery/discarded/` にも `B`）。**外部版 `C`**: ディスク |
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
     - **`rename` 成功後の `std::fs::metadata` 失敗**（`atomic.rs:98`）では、原本が置換済みでも一般 IO エラーまたは `NOT_FOUND` が返り得る（後者も原本未置換の証拠にはならない。行 #47・#48 で単体コードから断定せず原本パスを収束再照会することで吸収する）。
     - **観測できない同一内容への復帰**（照合も watcher 通知も挟まずに外部で `B → C → B` と同一ハッシュへ戻った場合）は検出保証の外とする。
     - 通常の「自分の版」保存（`composed: false`）で原本へ `M` を書いたあとに追記 `M → M'` と外部変更 `C` が重なった場合、最新原稿 `M'` は Editor＋live 控えに残るが、追記前の旧 `M` の `recovery/discarded/` への退避は保証しない（`history/` の `after_save` はベストエフォート）。未表示の書込済み本文を `discarded/` へ必ず残す I7 保証の対象は、**成功応答を受けた**部分決定（`composed: true`）の送信内容（`UnseenBody`）である（退避失敗時はメモリ保持・次周期再試行。置換後に成功応答が無い場合は現行モデル `save-flow-model.test.ts:507-513` と同様に I7 対象外）。
     - プロセス強制終了時や削除失敗時に残った一時ファイル（`.<name>.<nanos>.tmp`）の後始末は保証しない（`list_discarded` および文書走査は一時ファイルを無視する）。

#### 4.2 中間クラッシュ点ごとのディスク状態と再起動リカバリ

再起動時の `open()`（`index.ts:351-376`）の復元状態は、live 控えの有無・ディスク本文との一致（一致なら `clean`＋自動掃除）・`base` の有無とハッシュ一致（不一致なら `recovered (stale)`、一致なら通常の `recovered`）によって決まる。

| クラッシュ点 | 原本ディスク | App Data の live 控え | `recovery/discarded/`・`history/` | 再起動時の `open()` の挙動 |
|---|---|---|---|---|
| (a) `checking` または `backing_up` の `write_atomic` `rename` 前 | `B`（または `C`）未変更 | 直近永続化済みの `M`（`base = A`）※未永続化なら無し | 退避未完了（`.tmp` が残っても無視） | live 控えがありディスク本文と異なれば `base` 照合により `recovered (stale)`（`base` ハッシュ一致時は `recovered`）、本文一致または控え無しなら `clean` |
| (b) `backing_up` 完了後、`keep_external_before_overwrite` 前 | `B`（または `C`）未変更 | 直近永続化済みの `M`（`base = A`） | `discarded/` に `B` あり | 同上（`M` の永続化済み分と `B` は双方保全済み） |
| (c) `keep_external_before_overwrite` 完了後、`write_atomic_checked` の `rename` 前 | `B`（または `C`）未変更 | 直近永続化済みの `M`（`base = A`） | `history/` (`external`) に `B`（stale 時は `discarded/` にも `B`） | 同上（`M` の永続化済み分と `B` は双方保全済み） |
| (d) `write_atomic_checked` の `rename` 完了後、`clearSaved` 前 | 完全な `M`（置換済み） | 直近永続化済みの `M`（または置換前の旧永続化版、`base = A`） | `history/` (`external`) に `B`（stale 時は `discarded/` にも `B`） | `findRecovery` が live とディスク `M` を比較: 一致すれば live を自動掃除して `clean`、旧版なら `base` 照合で `recovered (stale)` または `recovered` として開きディスク `M` を自動上書きしない |
| (e) `clearSaved` 完了後 | 完全な `M` | 削除済み（`clearRecoverySnapshot` 成功時に限る。削除失敗時は残存し次回保存・起動時に処理：`index.ts:431-436`） | `history/` (`external`) に `B`（stale 時は `discarded/` にも `B`） | 基本は `clean` で `M` を開く（live 残存時も原本 `M` と同内容なら自動掃除して `clean`。ただし書込前の控え更新と `clearRecoverySnapshot` の両方が失敗して古い live が残った場合は (d) と同様に `base` 照合で `recovered (stale)` / `recovered` となり、原本 `M` は残るが常に `clean` とは限らない：`index.ts:351-376, 431-436, 855-869`） |

#### 4.3 自己点検（保証範囲内で「M や外部版が失われる／未確認の外部版を黙って上書きする行」= 0 件）

全 50 行を 1 行ずつ点検した結果:

- **画面の最新原稿 `M` / `M'`（クラッシュ時は永続化済み版）が失われる行: 0 件**
  - どの失敗・再競合・外部削除・送信前追記中止・中断（クラッシュ含む）でも、プロセス生存中は最新原稿 `M` / `M'` が Editor と live 控え予約に残り、クラッシュ時は永続化済みの live 控え（`base = A`）または置換済み原本（行 #40 の退避後中止かつ `writeLatest` 失敗時は `recovery/discarded/` の写し）から復元できる。
  - 利用者が明示的に捨てた行（#8 再読込・#10 破棄して閉じる・#39 `rechecking` 中の先行確定）では、`setAside` が `keepUnseen()` と `M` の `recovery/discarded/` への退避を完了したあとにだけ破棄を確定する。
  - 前回部分決定の未表示本文 `unseen` は、未決着に入る前の `idle` で `keepUnseen()` を必須実行（#3）するため I7 を通過しない。
  - 正常保存（#44）では、ディスクに `M` が書けて確認されたあとにだけ `clearSaved` で live 控えを削除する。
- **確認していない外部版（`C` / `D` / `B'`）を Quiet が黙って上書きする・失わせる行: 0 件**
  - 受付時に固定した `target = B` と `conflictEpoch` を照合し、二重押下や先行操作の更新を合流・失効させる（#4・#21・#30・#41）ため、`B` への押下で新版 `C` を上書きしない。
  - `checking` / `backing_up` / `rechecking` / `preparing` / `failed` のいずれでも原本へ書き込まず、`rechecking` は構造上書込へ戻らない（#33〜#41）。
  - `writing`（#44・#49）で原本を上書きできるのは、受付時固定 `B` に対する照合・前回 `unseen` 退避・stale 時 `recovery/discarded/` 退避・`history/` (`external`) 記録・最終照合をすべて完了したあとだけである（最終照合〜`rename` 間の極小窓と観測不能な同一内容復帰は §4.1 の境界どおり）。
  - `writing` で一般 IO エラーまたは `NOT_FOUND` が返った場合（#47・#48）も単体コードから原本状態を断定せず収束再照会し、`backing_up` でも退避先由来の `NOT_FOUND` を原本削除と誤認しない（#27・#28）。
  - 外部削除（`missing`）を観測したあとは、`NoticeWindow`（`removed` / `removed_then_changed`）と `missing` 時の `noteNotice` 規則（`hold` / `recheck`）により、削除前の遅延変更通知 `C` や削除前読取結果 `C` で `missing` を解除せず（#12・#17・#27・#37・#38・#42・#45〜#49）、削除後に開始した新規 `documentRevision(path)` で実ディスク再作成が確認された場合のみ `conflict` へ移る（いずれも追加保存 0 回）。

---

### 5. Issue #104 と Issue #105 の境界

Issue #104 と Issue #105 は同じ `keepMine()` の退避経路に触れるが、責務を次のように分離し、**単一の `SaveFlow` 状態機械を共有する**ことで干渉を防ぐ。

| 観点 | Issue #104（本 ADR ＋ 実装 PR 2） | Issue #105（後続 PR） |
|---|---|---|
| **解く問題** | 退避直前・退避中の外部変更（`CONFLICT`）や原本の外部削除（`NOT_FOUND`）が監視通知遅延時に一般の退避失敗（`NOT_KEPT_MESSAGE`）として隠れ最新外部版 `C` を確認できない問題、退避先 `NOT_FOUND` の誤認、再押下・遅延通知（`D` 後の遅延 `C`・削除後の遅延 `C` 含む）・複合順序・置換結果不明時の誤判定。 | 送信前（`checking` / `backing_up` / `preparing`）の IME 入力／本文編集（`M → M'`）で保存が無言で止まり、再試行時に同一外部版 `B` を何度も `recovery/discarded/` へ書いて 50 件枠を消費する問題。 |
| **PR 2 で実装する範囲** | (1) `SaveFlow` に `checking` / `backing_up` / `rechecking`・`sendWrite` 直前まで維持する `mismatch`・削除を含む照会ごとの `NoticeWindow`（`none` / `single` / `multiple` / `removed` / `removed_then_changed`）・`noteDelete`・`missing` 時の `noteNotice`（`hold` / `recheck`）・受付スナップショット（`conflictEpoch`＋`target` 固定）を追加し、`keepMine()` を `saveChain` 上で状態機械駆動にする（`keepUnseen()` は未決着前の `idle` で必須実行）。<br>(2) Rust 側で `backup_external_revision`（および `write_atomic_checked`）の原本 `NOT_FOUND` と退避先／一時ファイル `NOT_FOUND` を分離し、TS 側も `NOT_FOUND`・一般 IO 失敗（#27・#28・#47・#48）で原本パスを収束再照会する。`CONFLICT` と `mismatch` は書込不可の `rechecking` へ送る。<br>(3) 送信前の判定点（#19〜#20・#25〜#29・#42〜#43）、`rechecking` 反映（#37〜#38）、および `failed`（#45〜#48、特に保留版通知なしの #46）で必ず `syncPendingEdit(false)` と削除優先（遅延 `C` 通知による `missing` 解除禁止・削除前読取無効化・削除後新規照会での実再作成確認）を適用し、優先順（`missing` > `rechecking` > 退避失敗 > 追記のみの `aborted_by_edit`）に従って 0 損失で処理する（送信後 #49 は `settleWrite` に従う）。 | (1) #104 が設けた送信前入力中止遷移（`aborted_by_edit`：外部変化なしの #20・#29・#43）に対し、**未保存であることと再試行手順を明示する通知／バナー文言**を接続する。<br>(2) すでに退避済みの外部版（`{ path, loadId, contentHash }` 等）を状態機械のスコープで 1 か所に保持し、再試行時に**同一の外部版 `B` なら `backupExternalRevision` の重複実行を省く**（ただし外部版が `C ≠ B` へ変わった場合は必ず新規退避する）。 |
| **実装しない範囲（非干渉の約束）** | ・送信前入力中止専用の通知／バナー文言の変更（#105 の責務）。<br>・同一外部版 `B` の重複退避スキップ最適化（#105 の責務）。 | ・`CONFLICT` / `NOT_FOUND` のエラー分類や `rechecking` による収束再照会を別フラグで重複実装しない（#104 の `SaveFlow` をそのまま使う）。<br>・複合時（送信前追記＋外部変更／削除）に #104 の再競合・削除の優先判定を落とさない。 |
| **状態機械どうしが干渉しない理由** | #104 の `SaveFlow` が優先順（`missing` > `rechecking → changed` > `backup_failed` > `aborted_by_edit`）を**最初から別の遷移結果**として一意に決定する。 | #105 は (a) 外部変化なしの `aborted_by_edit` の遷移先に通知表現を繋ぎ、(b) `checking → backing_up` の遷移条件に「退避済み外部版のハッシュ一致」を 1 か所だけ差し込む（`loadId` 変更・保存成功・`rechecking` で自動失効）。真偽値フラグの乱立や #104 の `CONFLICT`・`missing` 経路との競合が起きない。 |

---

## 実装 PR（PR 2）での検証計画

`docs/playbooks/data-safety-pr.md` の手順 3〜5 に従い、PR 2 では以下を合わせて実装・検証する（初回独立レビュー 4 件＋第 2 回独立レビュー 3 件＋第 3 回独立レビュー 1 件および実装確認点をすべて固定テスト化する）。

1. **純粋状態機械の単体テスト（`src/domain/document/save-flow.test.ts`）**:
   - `checking` / `backing_up` / `preparing` / `rechecking` の全遷移、`mismatch` が `preparing` を含め `sendWrite` 直前まで後続の遅延 `B` 通知で消えないこと、`NoticeWindow`（`none` / `single` / `multiple` / `removed` / `removed_then_changed`）が 1 照会中の複数版通知（`D` → 遅延 `C`）や削除観測（`noteDelete` → 遅延 `noteNotice(C)` で `removed_then_changed` を維持し `single(C)` へ戻さない）を消さないこと、`known.missing` 時の `noteNotice` が `isNoting` 中は `"hold"`・`idle` 中は `"recheck"` を返し `"external"` にしないこと、`failWrite` が削除・保留通知を消さないこと、`rechecking` が `isUnsettled = false` で書込へ遷移できないこと、応答の `FlowKey` 照合。
2. **順序の固定回帰テスト（`src/services/document-service/recovery.test.ts`・`document-service.test.ts`）**:
   - **指摘 #1（再押下）**: 通知なしで `B` に対する `keepMine()` を 2 回続けて呼び、1 回目が退避 `CONFLICT` で `incoming = C` になったとき、利用者が選び直すまで保存 0 回・原本 `C`・原稿 `M` であることを検証する。
   - **指摘 #2・第 2 回レビュー #1（収束再照会と `NoticeWindow`・競合）**:
     - `backupExternalRevision` の `CONFLICT`（通知遅延・`B → C → B` 復帰を含む）、`C` 観測後の遅延 `B` 通知（`mismatch` 非消去）、`rechecking` 照会中の遅延 `B` 通知（`C` を `B` へ巻き戻さない）、**`documentRevision` が `C` を読取 → 応答前に `D` 通知 → 遅延 `C` 通知（`NoticeWindow = multiple` で `C` 確定を防ぎ `D` へ収束）**、読取失敗・上限未収束（`incoming = null`、再選択まで保存 0 回）。
     - 退避成功後の純粋な `B` 重複通知（未決着 `backing_up` のまま有界再照合して再開／不一致・`multiple` 時は `rechecking`）。
     - `rechecking` 中の `close(discard)`・`reloadFromDisk`（`commit` 前後 2 通りの順序）。
   - **第 3 回レビュー #1（削除通知後の遅延変更通知の無効化と実ディスク再作成の区別、行 #12・#37・#38・#45〜#49）**:
     - `rechecking` で原本 `C` を読取（応答前）→ 外部削除通知（`missing`）→ 削除前の遅延 `C` 通知（＋未同期 IME 追記 `M → M'`）→ 削除前読取 `C` が返る順で、削除前読取 `C` を採用せず削除後の新規 `documentRevision` が `NOT_FOUND` を確認し、**`missing`・`incoming = null`・`M'` 保持・追加保存 0 回**となること。
     - 同じ順序でディスクへ実際に新版 `E` が再作成された場合のみ、削除後に開始した新規 `documentRevision` が `E` で収束して **`conflict`・`incoming = E`・`M'` 保持・追加保存 0 回**となること（遅延 `C` と実再作成の区別）。
     - `writing → failed`（行 #45〜#48、**特に保留版通知なしの行 #46 `EXTERNAL_NOT_KEPT` / `EXTERNAL_TOO_LARGE`**）でも削除優先が適用され、外部削除後および削除後の遅延 `C` 通知重複時に `incoming = B` や削除前読取 `C` へ戻さず **`missing`・`incoming = null`・`M'` 保持・追加保存 0 回**となること。
     - `idle (missing)`（行 #12）に遅延 `C` 通知が届いた場合も通知単体で `missing` を解除せず `documentRevision` で実ディスクを確認し、`NOT_FOUND` なら `missing` 維持、実再作成時のみ `conflict` へ移ること。
   - **第 2 回レビュー #2（送信前追記と外部変化の複合優先順・`preparing` での `mismatch` 保持）**:
     - 退避待ち・照合中に未同期 IME 入力（`markPendingEdit` で `M → M'`）→ 通知なしで `C` → 退避 `CONFLICT`（または外部削除）が重なったとき、`aborted_by_edit` で打ち切らず第 1 優先 `missing`／第 2 優先 `rechecking` へ進み、かつ反映前の `syncPendingEdit(false)` で `M'` と live 控え予約が失われないこと。
     - `preparing` 中に `B'`（ハッシュ同一・更新時刻違い、`verdict = "hold"`）通知 → 遅延 `B` 通知が届いたとき、`sendWrite` 直前検査が `flow.mismatch` で送信を禁止して `rechecking` へ送ること（原本上書き 0 回）。
     - 外部変化なしの送信前（`checking` / `backing_up` / `preparing`）の `M → M'` 追記でのみ `aborted_by_edit`（`incoming = B` 維持・原本未書込・`M'` 保持）になること。
   - **第 2 回レビュー #3（退避先・一時ファイル `NOT_FOUND` と原本削除の分離）**:
     - `backing_up` で原本 `B` が残っているのに退避先（App Data / `recovery/discarded/` / 一時ファイル）側が `NOT_FOUND` を返したとき（Rust 側の `IO_ERROR` 変換＋TS 側の原本 `documentRevision` 再照会）、`missing` に誤分類せず **`idle (conflict)`・`incoming = B`・`NOT_KEPT_MESSAGE`・保存 0 回**を維持すること（原本が実際に欠落している場合のみ `idle (missing)`）。
     - `writing → failed` で一般 IO エラー（履歴記録前の読取 IO 失敗・`rename` 成功後 `metadata` 失敗の模擬を含む）や `NOT_FOUND`（`.tmp` 消失・`rename` 後 `metadata` での `NOT_FOUND` を含む）が返ったとき、単体コードから断定せず原本パスを収束再照会して実ディスク版（削除確定時は `missing`、確認不能時は `null`）を反映すること。
   - **指摘 #3（未表示本文とロック順）**: 前回部分決定の `unseen` が残る状態で `keepMine()` を呼んだとき、未決着に入る前に `keepUnseen()` が実行され、失敗時は `conflict` 維持・退避 0 回・保存 0 回となること。
   - **指摘 #4（送信後追記と部分決定）**: 送信後（`writing` / `verifying`）の追記は `settleWrite` の優先順（`missing` > 照合失敗 > `shown` > 部分決定 `edited` > `saved`）に従い、部分決定で成功応答を受けた未表示送信内容 `D_decided` は `unseen` 経由で退避されること。
   - **比べる画面・`B'` 初回表示の整合（第 3 回レビュー実装確認点、行 #5〜#7）**: 比べる画面（`decideConflict(B, "mine")`）から stale 競合の退避 `CONFLICT` が起きたときに `outcome: "changed"` で最新外部版 `C` の差分へ再生成されること。また `incoming = B` のまま同一内容・更新時刻違いの `B'` を初めて比較表示したとき、`readCompare`（`index.ts:1257-1267`）が表示版 `B'` と `incoming`・`conflictEpoch` を整合させ（控え再書込中のより新しい通知は巻き戻さない）、安定した `B'` の再選択で行 #6 を繰り返さず行 #7 へ進めること。
3. **モデル検査の拡張（`src/services/document-service/save-flow-model.test.ts`、G-063）**: `backupExternalRevision` に対する `silent`（`CONFLICT` 誘発）・`remove`（原本 `NOT_FOUND` 誘発）・退避先 `NOT_FOUND` 模擬・`failAfter`・連続 `keepMine`・`preparing` での `B' → 遅延 B`・未同期 IME＋外部変化複合・`rechecking` / `failed` / `verifying` / `idle (missing)` での**削除通知 → 遅延 `C` 通知**および削除後の実ディスク再作成・`rechecking` 中の割り込み（削除／入力／破棄／再読込）の差し込みと陽性対照を追加し、不変条件 I1〜I8 を検証する。
4. **Rust 単体テスト＋実アプリ経路の E2E（`src-tauri/`・`e2e-native/`）**: `backup_external_revision` の原本 `NOT_FOUND` と退避先 `NOT_FOUND` 分離の Rust 単体テスト、および PR #96 独立レビュー指摘 #4 で未検証だった `backup_external_revision` の実 Rust command 経路（`lib.rs` 登録・`expected` 照合・`CONFLICT` 時の再競合確認）を通す。
5. **仕様・台帳の同期（PR 2 で実施）**: 実装完了に合わせて本 ADR の Status を `Accepted` へ更新し、`.specs/decisions/039-recovery-external-backup.md`・`.specs/domain/file-lifecycle.md`・`.specs/quality/guards.md`（G-020 / G-063）を同期する。
