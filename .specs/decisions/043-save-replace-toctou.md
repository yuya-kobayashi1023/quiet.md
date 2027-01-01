# ADR-043 — 保存時の版照合〜置換間 TOCTOU 防止と保証境界の設計（#77 設計）

Status: Proposed（PR 1/2: 不変条件・保存置換フロー段階表・OS 保証境界・上位契約整合・検証計画の設計。実装は PR 2/2）
Refs: #77

## 背景

Issue #77（「保存時の版照合後に外部から変更・削除されたファイルを置換してしまう競合を防ぐ」）に対し、PR #75 および PR #123（G-030）で以下までは実装・固定テスト済みである（`origin/master` 基準）。

- `src-tauri/src/commands/document.rs:55-90`（`save_checked`）が、`keep_external` の有無に応じて上書き前履歴（`keep_external_before_overwrite` / `keep_before_overwrite`）を記録し、原本照合で版不一致なら履歴未書込のまま `CONFLICT` を返す。
- `src-tauri/src/filesystem/atomic.rs:45-92`（`write_with_sync`）が、`File::create_new(&tmp)` で一時ファイルを排他作成して `write_all`・`sync_all` 完了後に `matches_revision(path, expected)?` で原本ハッシュを再照合し、失敗時は原本の競合・削除を優先しつつ自分が作った `&tmp` のみを削除する。

一方で、現行実装には次の 4 つの穴・未整理点が残っている（issue #77 の 2026-12-19 / 2026-12-23 コメントおよび ADR-041 §2.5 指摘事項）。

1. **`std::fs::rename(&tmp, path)` による削除済み原本の無断復活**:
   - Windows の `std::fs::rename`（`SetFileInformationByHandle(FileRenameInfo, ReplaceIfExists=TRUE)`）および POSIX の `rename(2)` は、置換先 `path` が存在しなくても新規作成として成功する。そのため最終照合（`matches_revision`）完了後に外部削除（`A → absent`）が挟まると、削除されたはずの原本が保存で復活する。
2. **最終照合〜置換間の外部更新（`A → C`）と 2 回パス解決のズレ**:
   - 現行 `matches_revision` → `current_revision`（`src-tauri/src/filesystem/mod.rs:151-167`）は `std::fs::read(path)` と `std::fs::metadata(path)` を別のパス解決で行っている。また `tmp.sync_all()` 完了後・置換直前の最終照合と置換実行自体は不可分ではなく、その間に別アプリが `C` を書き込むと外部版 `C` が履歴にも残らず上書きされ得る。
   - ユーザー空間のファイルシステム API で**実際に閉じられる範囲**と**OS 原理上残る極小の境界**を、外部ツールを壊さない制約のもとで明確に定義し切る必要がある。
3. **一時ファイル `&tmp` 由来の `NotFound` と原本削除の混同**:
   - 現行 `atomic.rs:84-85` は `written.map_err(|e| NativeError::from_io(&e, &tmp))?` と `rename` 失敗をそのまま `NativeError::from_io` に通すため、アンチウイルス隔離等で `&tmp` だけが消えた場合にも `NativeError::NotFound` が返り、上位 `SaveFlow` が原本削除（`missing`）と誤認し得る（ADR-041 §2.5 の指摘と一致）。
4. **最終照合直前／置換直前の決定論的同期テストの不足**:
   - 現行テスト（G-030）は `sync` クロージャ内（`sync_all` の内側）に介入するだけで、独立した置換直前同期点（`after_sync` / `before_replace`）に対する外部変更・外部削除・置換失敗・`&tmp` 消失の固定テストおよび `ReplaceFileW` による削除非復活の固定検証が未整備である。

本 ADR は `docs/playbooks/data-safety-pr.md` に従い、実装（PR 2/2）の前に以下を確定する。

- 1 行の不変条件
- 保存置換フローの全段階（初回版照合〜後始末）と出来事ごとの状態・結果表（0 件損失自己点検）
- OS ごとの置換手段比較（Windows `ReplaceFileW`・共有モード付きハンドル保持・POSIX 方式）と保証できる範囲／残る OS 境界
- `save_document` 内の `history` / `self_writes` 副作用順序および上位 `DocumentService` / `SaveFlow` / ADR-041 との契約整合
- PR 2/2 の決定論的 Rust テスト計画（G-002 / G-030 拡張）

---

## 決定

### 1. 不変条件（1 行）

> **`expected` 付き保存は、`tmp` の排他作成・書込・`sync_all` 完了後に単一ハンドルで原本の存在と内容ハッシュ `expected` の一致を再照合し、既存原本の存在を前提とする置換（Windows は `ReplaceFileW`、POSIX は最終照合直後の `rename`）を通過したときだけ原本を置き換え、途中の外部変更・外部削除・置換失敗・一時ファイル異常では原本を改変・再作成せず、未保存本文を履歴や自己保存記録へ混ぜず、自分が作成した一時ファイルを確実に削除する（置換実行自体のカーネル境界に原理的に残る極小窓は明示し、上位 `SaveFlow` の収束再照会へ引き継ぐ）。**

- 保護ロジックは `src-tauri/src/filesystem/atomic.rs`（単一の置換関数 `write_with_hooks`）と `src-tauri/src/commands/document.rs`（`save_checked`）に集約し、新しい状態フラグや常設 UI・設定項目は増やさない（`principles.md` §11 (a)(b)(c)、`AGENTS.md` §4）。
- 公開 IPC 契約（`SaveInput` / `DiskRevision` / `NativeError` のエラーコード種別）は変えない。ただし `&tmp` 由来の `NotFound` は原本欠落の `NativeError::NotFound` と混同せず `NativeError::IoError` へ正規化する。

---

### 2. 保存置換フローの段階定義と状態・結果表

#### 2.1 保存置換フロー（全 8 段階 ＋ テスト用同期点 H1 / H2）

```text
[Stage 1] 初回版照合・上書き前履歴記録（commands/document.rs: save_checked）
    │     canonicalize → ensure_allowed
    │     keep_external=true : expected 必須 → read(path) → hash==B 確認 → history.keep_external（必須）
    │     keep_external=false: expected==self_writes.last_written なら省略、以外は read(path) → hash==A 確認 → history.before_overwrite（ベストエフォート）
    ▼
[Stage 2] シリアライズ（filesystem::serialize）
    │     メモリ上の純粋変換（LF/CRLF・BOM 復元）。Stage 1 失敗時はディスクへ一切触れない
    ▼
[Stage 3] 事前原本確認・作成時刻控置（filesystem/atomic.rs: write_with_hooks）
    │     expected.is_some(): metadata(path) で原本の存在確認・created 控置（NotFound なら tmp 未作成で即終了）
    │     expected.is_none(): 必要なら親ディレクトリ作成、存在すれば created 控置
    ▼
[Stage 4] 一時ファイル排他作成・書込・sync_all（同ディレクトリ .<name>.<nanos>.tmp）
    │     File::create_new(&tmp) → write_all(bytes) → sync_all() → drop(file)
    │     ※ 失敗しても即 return せず Stage 5 へ進み、原本の Conflict / NotFound を優先判定したうえで created_temp なら &tmp を削除
    ▼
 ── [同期点 H1: after_sync] ── sync_all 完了・tmp ハンドル解放直後、最終版再照合の直前（テスト用コールバック／Barrier 注入点）
    ▼
[Stage 5] 置換直前の最終版再照合（verify_target_revision ＋ Stage 4 結果評価）
    │     expected.is_some():
    │       1. File::open(path) の単一ハンドルで read_to_end + file.metadata() を取得（2 回のパス解決によるズレを排除）
    │       2. NotFound → Err(NotFound(path)) / hash != expected.content_hash → Err(Conflict(path)) / 他読取失敗 → Err(from_io(e, path))
    │     全経路:
    │       3. Stage 4 の written 結果を検査。失敗時は map_temp_io_error(e, &tmp) で変換
    │          （※ &tmp の NotFound は原本削除と混同しないため IoError へ変換。AlreadyExists は既存通り AlreadyExists）
    ▼
 ── [同期点 H2: before_replace] ── 最終版再照合通過・written 成功確認直後、原本置換の直前（テスト用コールバック／Barrier 注入点）
    ▼
[Stage 6] 原本置換（replace_target(&tmp, path, expected.is_some())）
    │     expected.is_some() かつ Windows: ReplaceFileW(path, &tmp, NULL, REPLACEFILE_IGNORE_MERGE_ERRORS | REPLACEFILE_IGNORE_ACL_ERRORS, NULL, NULL)
    │       - 原本不在（H2 での外部削除）をカーネル側で ERROR_FILE_NOT_FOUND 拒否（削除文書を再作成しない）
    │       - ERROR_FILE_NOT_FOUND / ERROR_PATH_NOT_FOUND は path の実在を再確認し、原本不在のみ NotFound、原本残存（&tmp 消失）は IoError
    │       - ERROR_SHARING_VIOLATION / ERROR_LOCK_VIOLATION / ERROR_UNABLE_TO_REMOVE_REPLACED / ERROR_ACCESS_DENIED → PermissionDenied(path)
    │       - ERROR_NOT_SUPPORTED / ERROR_INVALID_FUNCTION のみ、直前に Stage 5 を再実行したうえで std::fs::rename へ限定フォールバック
    │     expected.is_some() かつ POSIX: std::fs::rename(&tmp, path)（&tmp 消失時は path 実在確認で IoError に分離）
    │     expected.is_none()（全 OS）: std::fs::rename(&tmp, path)
    │     ※ 失敗時は created_temp == true のときだけ remove_file(&tmp) を確実実行
    ▼
[Stage 7] 後処理（作成時刻復元・親ディレクトリ同期・新 DiskRevision 取得・後始末）
    │     - created 復元: Windows ReplaceFileW 成功時は OS が保持するため不要。macOS および Windows rename 経路のみベストエフォート restore_created
    │     - 親ディレクトリ同期: POSIX のみ File::open(parent) → sync_all() をベストエフォート実行（失敗はログのみで保存成功を維持）。Windows は no-op
    │     - metadata(path) で新 DiskRevision（modified_at, size=bytes.len(), content_hash）を返却（metadata 失敗時はエラー返却。置換済み境界は §3.3・§4.2 参照）
    ▼
[Stage 8] 上位後処理（commands/document.rs: save_checked）
          Stage 7 成功時のみ: self_writes.record(&path, &revision.content_hash) → history.after_save(&path, &bytes)
          Stage 1〜7 失敗時: 一切実行しない
```

#### 2.2 全段階 × 外部変更・外部削除・置換失敗・一時ファイル異常の状態・結果表（全 19 行）

記号の定義:

- **`M`**: 画面の原稿（`session.text`。保存しようとしている本文。上位 `DocumentService` の Editor ＋ App Data の live 控えに保持）
- **`A`**: 通常保存時の期待版（`expected_revision`）
- **`B`**: 競合解消保存（`keep_external = true`）時の確認済み外部版（`expected_revision`）
- **`C`**: 保存開始前または保存途中に外部アプリが書き込んだ新しい外部版（`hash(C) != hash(A/B)`）
- **`absent`**: 原本が外部から削除（または別名へ改名）され `path` に存在しない状態

| # | 段階 / 同期点 | 起きる出来事 | 遷移・戻り値 | ディスク上の結果（原本・`.tmp`・`history/`・`self_writes`） | 画面の原稿 `M` と外部版がどこに残るか |
|---|---|---|---|---|---|
| 1 | Stage 1（初回照合・`keep_external=false`） | 既に外部変更（`A → C`）済み（`expected != last_written` 経路） | Stage 1 で中断 → `Err(Conflict)` | 原本 **`C` 不変**。`.tmp` 未作成。`history/` 未書込（`C` を誤記録しない）。`self_writes` 未更新 | **M**: Editor ＋ live 控え（即時書込）。**C**: 原本ディスク |
| 2 | Stage 1（初回照合・`keep_external=false`） | 既に外部変更（`A → C`）済み（`expected == last_written` 高速省略経路） | Stage 1 通過 → Stage 4 実行 → **Stage 5 で検出** → `Err(Conflict)` | 原本 **`C` 不変**。自製 `.tmp` 削除（残存 0）。`history/` 未書込。`self_writes` 未更新 | **M**: Editor ＋ live 控え。**C**: 原本ディスク |
| 3 | Stage 1（初回照合・`keep_external=true`） | 既に外部変更（`B → C`）済み | Stage 1 で中断 → `Err(Conflict)` | 原本 **`C` 不変**。`.tmp` 未作成。`history/` 未書込（`C` を誤記録しない）。`self_writes` 未更新 | **M**: Editor ＋ live 控え（`base` 維持）。**C**: 原本ディスク |
| 4 | Stage 1（初回照合・`keep_external=true`） | 既に外部削除（`B → absent`）済み | Stage 1 で中断 → `Err(NotFound)` | 原本 **不在維持**。`.tmp` 未作成。`history/` 未書込。`self_writes` 未更新 | **M**: Editor ＋ live 控え。原本なし（`missing`） |
| 5 | Stage 1（`keep_external=true`） | `history.keep_external` が容量超過または書込失敗 | Stage 1 で中断 → `Err(ExternalTooLarge)` / `Err(ExternalNotKept)` | 原本 **`B` 不変**。`.tmp` 未作成。`self_writes` 未更新 | **M**: Editor ＋ live 控え。**B**: 原本ディスク |
| 6 | Stage 3（事前原本確認・`expected=Some`） | Stage 1 完了後（または `keep_external=false` の `NotFound` 遅延後）に外部削除（`A/B → absent`） | Stage 3 で中断 → `Err(NotFound)` | 原本 **不在維持**。`.tmp` 未作成。Stage 1 で照合済み `A/B` を記録済みなら `history/` に残存（巻き戻さない）。`self_writes` 未更新 | **M**: Editor ＋ live 控え。照合済み旧版は `history/` に保全（該当時） |
| 7 | Stage 4（`.tmp` 作成・書込・`sync_all`） | 一時ファイル名衝突（他保存の `.tmp` が既存）かつ原本 `A/B` 不変 | `created_temp = false` → Stage 5 一致確認後 → `Err(AlreadyExists)` | 原本 **`A/B` 不変**。**他保存の `.tmp` は削除せず保全**。`self_writes` 未更新 | **M**: Editor ＋ live 控え。**A/B**: 原本ディスク |
| 8 | Stage 4（`.tmp` 作成・書込・`sync_all`） | `.tmp` 作成／書込／`sync_all` 失敗 かつ 原本が外部変更（`A/B → C`）または外部削除（`absent`） | Stage 5 を優先評価 → **`Err(Conflict)` / `Err(NotFound)`**（`.tmp` 失敗で競合・削除を隠さない） | 原本 **`C` 不変 / 不在維持**。`created_temp == true` のときのみ自製 `.tmp` 削除（残存 0）。`self_writes` 未更新 | **M**: Editor ＋ live 控え。**C**: 原本ディスク（削除時はなし） |
| 9 | Stage 4（`.tmp` 作成・書込・`sync_all`） | `.tmp` 書込／`sync_all` 失敗（`NotFound`・容量不足・IO エラー）かつ 原本 `A/B` 不変 | Stage 5 一致確認後 → **`Err(IoError)`**（または `PermissionDenied`。**`&tmp` 由来の `NotFound` は `IoError` へ変換し原本 `NotFound` と混同しない**） | 原本 **`A/B` 不変**。自製 `.tmp` 削除（残存 0）。`self_writes` 未更新 | **M**: Editor ＋ live 控え。**A/B**: 原本ディスク |
| 10 | 同期点 H1（`after_sync`）〜 Stage 5 開始前 | **外部変更（`A/B → C`）**（同サイズ・同 mtime 含む） | Stage 5 単一ハンドル照合でハッシュ不一致検出 → **`Err(Conflict)`** | 原本 **`C` 不変**。自製 `.tmp` 削除（残存 0）。Stage 1 の `A/B` 履歴は維持、`C` と `M` は未記録。`self_writes` 未更新 | **M**: Editor ＋ live 控え。**C**: 原本ディスク（100% 保全） |
| 11 | 同期点 H1（`after_sync`）〜 Stage 5 開始前 | **外部削除（`A/B → absent`）** | Stage 5 単一ハンドル照合で `NotFound` 検出 → **`Err(NotFound)`** | 原本 **不在維持**（再作成しない）。自製 `.tmp` 削除（残存 0）。`self_writes` 未更新 | **M**: Editor ＋ live 控え。原本不在維持（`missing`） |
| 12 | Stage 5（最終照合） | 原本の読取権限剥奪・排他ロックによる読取失敗 | Stage 5 で失敗 → `Err(PermissionDenied)` / `Err(IoError)` | 原本 **`A/B` 不変**。自製 `.tmp` 削除（残存 0）。`self_writes` 未更新 | **M**: Editor ＋ live 控え。**A/B**: 原本ディスク |
| 13 | 同期点 H2（`before_replace`）〜 Stage 6 置換実行前 | **外部削除（`A/B → absent`）［Windows `ReplaceFileW`］** | `ReplaceFileW` が `ERROR_FILE_NOT_FOUND` で失敗 → `path` 不在確認 → **`Err(NotFound)`** | 原本 **不在維持（再作成しない）**。自製 `.tmp` 削除（残存 0）。`self_writes` 未更新 | **M**: Editor ＋ live 控え。原本不在維持（`missing`） |
| 14 | 同期点 H2（`before_replace`）〜 Stage 6 置換実行前 | **外部削除（`A/B → absent`）［POSIX `rename(2)`・Windows 非対応 FS フォールバック］** | OS 境界（§3.3）: `rename` が新規作成として成功 → `Ok(DiskRevision)`（`M` を作成） | 原本に `M` が再作成される。`.tmp` 残存 0。**原理的に残る非保証境界**として明示 | **M**: ディスク ＋ Editor（削除意図の非保持は §3.3 の保証外境界） |
| 15 | 同期点 H2（`before_replace`）〜 Stage 6 置換実行前 | **外部変更（`A/B → C`）［全 OS］** | OS 境界（§3.3）: カーネル置換は内容ハッシュを検査できないため成功 → `Ok(DiskRevision)` | 原本が `M` で上書きされる（`C` は履歴に未記録）。`.tmp` 残存 0。**原理的に残る非保証境界**として明示 | **M**: ディスク ＋ Editor。**C**: OS 境界外（§3.3） |
| 16 | Stage 6（原本置換） | **権限制限・他アプリのロック**（`FILE_SHARE_READ` 保持・読取専用・対象がディレクトリ等）による置換失敗 | Windows は `ERROR_SHARING_VIOLATION` / `ERROR_LOCK_VIOLATION` / `ERROR_UNABLE_TO_REMOVE_REPLACED` / `ERROR_ACCESS_DENIED` を **`Err(PermissionDenied)`** へ正規化（POSIX は `PermissionDenied` / `IoError`） | 原本 **`A/B` 不変**。自製 `.tmp` 削除（残存 0）。`self_writes` 未更新。ロック解放後の同一 `expected` 再試行で保存可能 | **M**: Editor ＋ live 控え。**A/B**: 原本ディスク |
| 17 | Stage 6（原本置換） | **`&tmp` だけ消失**（原本 `A/B` は残存）した状態で置換失敗 | `ERROR_FILE_NOT_FOUND` / `ENOENT` を受けて `path` の実在を再確認 → 原本残存のため **`Err(IoError)`**（`NotFound` を返さない） | 原本 **`A/B` 不変**。`.tmp` 残存 0。`self_writes` 未更新 | **M**: Editor ＋ live 控え。**A/B**: 原本ディスク（誤 `missing` なし） |
| 18 | Stage 7（置換成功後の `metadata(path)`） | 置換成功直後に原本が外部削除・読取不可になり `metadata(path)` が失敗 | `Err(NotFound)` / `Err(IoError)`（置換自体は完了済み。`self_writes`・`after_save` は未実行） | 原本は `M` へ置換済み（直後に外部削除されたなら不在）。`.tmp` 残存 0。上位 `SaveFlow::failed`（ADR-041）が原本パスを収束再照会して実盤へ整合 | **M**: Editor ＋ live 控え（置換後削除されても Editor ＋ live 控えから保全） |
| 19 | Stage 1〜8 正常完了 | 外部変更・削除・障害なし | `Ok(DiskRevision)`（`size = bytes.len()`, `content_hash = blake3(bytes)`） | 原本が完全な **`M`** へ置換済み。`.tmp` 残存 0。`self_writes` 更新済み。`history` に `A/B`（該当時）および `after_save`（10 分間隔該当時）記録 | **M**: 原本ディスク ＋ Editor（`verifying` 通過後に live 控えを掃除） |

---

### 3. OS ごとの置換手段の比較と保証境界の定義

#### 3.1 現行 `std::fs::rename(&tmp, path)` の 2 つの問題

1. **原本不在でも新規作成として成功し、削除文書が復活する**:
   - Windows の `std::fs::rename`（内部的に `SetFileInformationByHandle(FileRenameInfo, ReplaceIfExists=TRUE)`）も POSIX の `rename(2)` も、置換先 `path` が存在しなくてもエラーにせず `&tmp` を `path` へ改名する。結果として、Stage 5 の最終照合完了後に外部で削除された原本が Quiet の保存によって無断で再作成される。
2. **`sync_all` 完了後の再照合と置換の非原子性、および 2 回パス解決・エラー混同**:
   - 現行 `matches_revision` は `std::fs::read(path)` と `std::fs::metadata(path)` を別々に呼び出しており、読取とメタデータ取得の間でファイル実体が入れ替わり得る。
   - さらに、`written` や `rename` で `&tmp` 側が `NotFound` になっても `NativeError::NotFound` として返るため、上位が原本削除と誤認する。
   - 一方、`sync_all` 完了前の外部更新 `C` は現行でも Stage 5 の `matches_revision` で検出できるが、最終読取開始〜置換完了の間の外部更新 `C` をユーザー空間から完全に不可分にする汎用 syscall は存在しない。

#### 3.2 置換手段・ロック方式の比較検討

| 案 | 対象 OS | 削除復活の防止（H2） | 外部更新 `A→C`（H1 / H2） | 外部ツール・監視・クラッシュへの副作用 | 採否と理由 |
|---|---|---|---|---|---|
| **A. 単一ハンドル最終照合 ＋ `ReplaceFileW`**（`expected.is_some()`、フラグ `REPLACEFILE_IGNORE_MERGE_ERRORS \| REPLACEFILE_IGNORE_ACL_ERRORS`、`lpBackupFileName = NULL`） | **Windows** | **防止できる**（原本不在はカーネルが `ERROR_FILE_NOT_FOUND` で拒否） | H1: **防止** / H2: 境界外（極小窓） | 原本を長時間ロックしない（OneDrive・アンチウイルス・他エディタを壊さない）。作成時刻・ACL・ADS をネイティブ保持し置換後の `restore_created` 書込 open を省ける。既存 `windows = "0.61"` に `Win32_Storage_FileSystem` feature を足すだけで新規依存ゼロ。`ReplaceFileW` が発し得る一時的な `REMOVED`/`MODIFIED` 通知列は Quiet watcher の 300ms debounce ＋ `path.exists()` ＋ `self_writes` ハッシュ抑制（`watcher/mod.rs:167-192`）で吸収される。特殊 FS の `ERROR_NOT_SUPPORTED` (50) / `ERROR_INVALID_FUNCTION` (1) のみ再照合付き `std::fs::rename` へ限定フォールバック。 | **採用（Windows 本線）**。過剰なロックなしで削除復活をカーネル水準で塞ぎ、現行の `birthtime` 保持（ADR-019）とも整合する最も現実的な方式。 |
| **B. 共有モード制限ハンドル保持**（`CreateFileW` で `FILE_SHARE_READ` のみ、または `FILE_SHARE_WRITE` 拒否） | Windows | 不可（置換前に閉じる必要あり） | H1: 防止 / H2: **閉じられない** | (1) `sync_all` 中に保持すると OneDrive・検索インデクサ・他エディタが `ERROR_SHARING_VIOLATION` で失敗する。(2) 最終照合中だけ `FILE_SHARE_READ` で開いても、他アプリが未変更のまま `GENERIC_WRITE` で開いているだけで Quiet の照合自体が失敗する。(3) `ReplaceFileW` も `FileRenameInfo` も自ハンドルが `FILE_SHARE_DELETE` なしで開いたままでは失敗するため直前に `CloseHandle` が必要になり、H2 の窓は消えない。 | **不採用**。外部ツールとの互換性を壊す割に H2 の窓を閉じられない。 |
| **C. 排他ロック ＋ インプレース上書き**（`SetFilePointer(0)` + `WriteFile` + `SetEndOfFile`） | Windows / POSIX | 防止可能（開いたハンドルへ書くため） | 排他中は防止可能 | **致命的**: 書込途中のクラッシュ・停電・書込エラーで原本が途中切れ／0 バイト化し、ユーザーデータを破壊する。`file-lifecycle.md` §5（「直接既存ファイルへ途中まで上書きしない」）と開発原則 (c) に明確に違反。 | **不採用（禁止）**。原子的置換の原則を破る。 |
| **D. Transactional NTFS（TxF / `MoveFileTransactedW`）** | Windows | 防止可能 | H2 は結局ロック次第 | Microsoft 公式に非推奨（deprecated）。FAT32 / exFAT / ReFS / SMB / クラウド同期フォルダで使えない。 | **不採用**。 |
| **E. 単一ハンドル最終照合（`File::open` → `read_to_end` + `file.metadata()`）＋ `std::fs::rename` ＋ 親ディレクトリ `sync_all`（ベストエフォート）** | **POSIX（macOS / Linux）** | H1: **防止** / H2: 境界外（`rename(2)` は不在でも成功） | H1: **防止** / H2: 境界外（極小窓） | 外部ツールをロックせず、新規クレート・`unsafe` 不要で全 POSIX FS で安定動作。単一ハンドル化により `read` と `stat` の 2 回パス解決ズレを排除し、照合〜置換の距離を最小化。 | **採用（POSIX PR 2/2 本線）**。Windows first・macOS 後追い方針（`AGENTS.md`）に合わせ、保証外境界を明示して運用する。 |
| **F. POSIX 交換置換**（macOS `renamex_np(..., RENAME_SWAP)` / Linux `renameat2(..., RENAME_EXCHANGE)` → 旧体 `unlink(tmp)`） | POSIX（macOS APFS / Linux ext4 等） | **防止できる**（対象不在は `ENOENT`） | H1: **防止** / H2: 境界外（※スワップ後に `tmp` へ移った `C` を戻す逆スワップは別競合と破損リスクを生むため行わない） | `libc` / `unsafe` FFI が必要で、exFAT・NFS・一部 FUSE は `ENOTSUP` / `ENOSYS` のためフォールバック必須。スワップ直後・`unlink(tmp)` 前のクラッシュで旧版が `.tmp` に残る（watcher はドットファイル無視のため無害）。 | **将来拡張（PR 2/2 見送り）**。macOS CI 整備後に「H2 の外部削除非復活」を macOS へ広げる候補として記録。 |
| **G. POSIX アドバイザリロック（`flock` / `fcntl`）** | POSIX | 不可 | 不可 | アドバイザリロックのため、ロックを取らない他エディタ・git・同期ツールを止められない。 | **不採用**。 |

#### 3.3 保証できる範囲と保証外の OS 境界（`file-lifecycle.md` §5 との対応）

**保証する範囲（本設計＋PR 2/2 実装で機械的に担保）**:

1. **H1 以前（履歴記録中・`tmp` 作成〜書込〜`sync_all` 完了まで）の外部変更・外部削除**:
   - Stage 5 の単一ハンドル再照合（`blake3` 内容ハッシュ比較、U-028）により全 OS で 100% 検出し、原本を変更・再作成せず `Conflict` / `NotFound` を返し、自製 `.tmp` を確実に削除する。
2. **Windows（`ReplaceFileW` 対応 FS）での H2（最終照合完了後〜置換実行前）の外部削除**:
   - `ReplaceFileW` が原本の実在を前提とするため、カーネル側で `ERROR_FILE_NOT_FOUND` 拒否され、原本不在確認のうえ `NotFound` を返す。削除済み原本は復活しない。
3. **失敗時の原本保全・一時ファイル残存ゼロ・エラー分離**:
   - Stage 1〜6 の失敗（書込・`sync_all`・照合・`ReplaceFileW`/`rename` 失敗）では原本を変更せず、`create_new` に成功した自製 `.tmp` のみを確実に削除する（他保存の `.tmp` には触れない）。
   - `&tmp` の作成・書込・同期失敗より原本の `Conflict` / `NotFound` を優先して返す。
   - `&tmp` 消失等の `NotFound` は `IoError` へ変換し、原本削除の `NotFound` と混同しない。
4. **クラッシュ耐性（半端な書込の防止）**:
   - 原本へ直接途中書込をしない。停電や強制終了が起きても原本は完全な旧版または完全な新版のいずれかである（下記 `ReplaceFileW` 1177 の例外を除く）。

**保証しない範囲（ユーザー空間からの置換で原理的に残る OS 境界）**:

1. **最終照合の読取開始〜置換完了の間（H2）の外部変更 `A/B → C`（全 OS）**:
   - 主流 OS に「内容ハッシュ条件付きアトミック置換」が存在せず、外部ツールを壊さない前提では必須排他ロックも取れないため、数マイクロ秒〜数十マイクロ秒の極小窓で別プロセスが書いた `C` は検出できず上書きされ得る（この場合 `C` は履歴にも残らない）。
2. **POSIX（`rename(2)`）および Windows `ReplaceFileW` 非対応 FS フォールバック時の H2 外部削除（`A/B → absent`）**:
   - `rename(2)` は置換先不在でも新規作成として成功するため、最終照合完了後〜`rename` 実行の極小窓で削除された場合は再作成され得る。
3. **`ReplaceFileW` の `ERROR_UNABLE_TO_MOVE_REPLACEMENT_2` (1177) および置換成功後の `metadata(path)` 失敗**:
   - `1177` は極めて稀な FS 障害で原本が OS 内部名へ移ったまま置換に失敗し得る状態であり、`metadata(path)` 失敗は置換完了後に原本が消えた・読めなくなった状態である。いずれも「エラー＝未置換」を保証せず、エラーを返して上位 `SaveFlow::failed` の実盤収束再照会へ委ねる。
4. **強制終了（`SIGKILL` / 停電）時・`remove_file(&tmp)` 自体が失敗したときの `.tmp` 残留**:
   - 孤立 `.tmp` はドット始まり＋`.tmp` 末尾のため watcher およびワークスペース走査に無視され、文書データ自体は損なわれない。
5. **照合と watcher の双方を挟まず同一内容へ戻った外部変更（`A → C → A`）**:
   - 内容ハッシュ一致のため競合としない（U-028、`file-lifecycle.md` §5）。

---

### 4. `save_document` 内の副作用順序と上位（`DocumentService` / `SaveFlow` / ADR-041）との契約整合

#### 4.1 `save_checked` 内の `history` / `self_writes` 副作用の順序と失敗時の扱い

実コード（`src-tauri/src/commands/document.rs:55-156`）の副作用を精査した結果、順序と失敗時の扱いを次のとおり固定する。

| 副作用 | 実行タイミング | 置換直前チェック（Stage 5）・置換（Stage 6）失敗時の扱い | 理由・既存契約との整合 |
|---|---|---|---|
| `keep_before_overwrite`（`keep_external=false`、`Open` / `External` 版） | Stage 1（置換**前**） | Stage 1 時点で既に `A → C` なら **未書込のまま `Conflict`**（`C` を誤記録しない）。Stage 1 通過後に Stage 5/6 で失敗した場合、既に書かれた `A` の版は **巻き戻さない（保持）** | ADR-037 §1（AC-S-2）により上書き前内容の記録は置換前に完了している必要がある。記録された `A` は実際にディスクに存在した照合済み版であり、未保存原稿 `M` や未確認版 `C` の誤記録ではない。既存テスト `document.rs:427, 465` が「`A` の履歴残存・`C` 未記録」を固定している。 |
| `keep_external_before_overwrite`（`keep_external=true`、`External` 版・必須） | Stage 1（置換**前**） | Stage 1 時点で `B → C` / `B → absent` なら **未書込のまま `Conflict` / `NotFound`**。記録不能なら `ExternalTooLarge` / `ExternalNotKept` で原本未置換。Stage 1 通過後に Stage 5/6 で失敗した場合、既に書かれた `B` の版は **巻き戻さない（保持）** | ADR-038 §3（AC-T-6 / AC-T-8）により、競合解消の上書き前に外部版 `B` を必ず履歴へ残すことが必須要件。置換後へ移すと直後クラッシュ時に `B` を失う。既存テスト `document.rs:595, 616` が「`B` の履歴残存・`C` 未記録」を固定している。なお置換がロック（`PermissionDenied`）で失敗して利用者が再試行を繰り返す場合は、`Trigger::External` 非間引き（AC-S-6）により `B` が重複記録され得るが、`max_versions_per_document`（100）の上限内で安全側に倒す（削除・データ消失は起きない）。 |
| `state.self_writes.record(&path, &revision.content_hash)` | Stage 8（置換**成功後のみ**） | **一切実行しない** | 未保存本文 `M` のハッシュを自己保存として登録すると、その後の外部変更通知を誤抑制する（#78 / G-031）。失敗時は必ずスキップする。 |
| `state.history.after_save(&path, &bytes)`（`Save` 版） | Stage 8（置換**成功後のみ**） | **一切実行しない** | ディスクへ書かれていない未保存本文 `M` を「保存された履歴版」として `history/` へ誤記録することを構造上防ぐ。 |

#### 4.2 上位 `DocumentService` / `SaveFlow` / ADR-041 との契約整合

`src/services/document-service/index.ts:823-838, 966-1002`（現行）および ADR-041（`SaveFlow` の `failed` 収束再照会・`deleteEpoch`・原本 `NotFound` と退避先／一時ファイル `NotFound` の分離）との突き合わせ結果:

| `save_document` の戻り値 | 通常保存（`keepExternal: false`）での上位遷移 | 競合解消保存（`keepExternal: true`）での上位遷移 | ADR-041 / `SaveFlow` との整合確認 |
|---|---|---|---|
| `Err(Conflict)`（Stage 1 / Stage 5） | `publishFailure` が `failWrite` → `documentRevision(path)` で最新盤 `C` を取得 → `saveState = "conflict"`, `incoming = C`（確認不能時は `null`）、`writeLatest` で `M` を live 控えへ即時保存 | 同左。`conflict`（`incoming = C`、`CONFLICT_CHANGED_MESSAGE`）で選び直させる（比べる画面は `outcome: "changed"` で再生成）。`base = A`・`M`・stale 時 `recovery/discarded/` 退避はすべて維持 | **完全整合**。ADR-041 の `failed` 収束再照会（`NoticeWindow`・`deleteEpoch`）がそのまま動作し、未確認の `C` を上書きしない。 |
| `Err(NotFound)`（Stage 1 / Stage 3 / Stage 5 / Windows Stage 6 `ReplaceFileW`） | 現行: `saveState = "missing"`, `writeLatest` で `M` 保持。<br>ADR-041: `failed` で原本パスを `documentRevision(path)` 再照会し、`NOT_FOUND` 確定で `deleteEpoch` 更新・`idle (missing)`（`incoming = null`, `M'` 保持） | 同左。`missing` へ遷移し、比べる画面を閉じ、`M` を Editor ＋ live 控えに保持（追加保存 0 回） | **完全整合**。Windows で H2 の外部削除が `ReplaceFileW` により `NotFound` となることで、削除文書を再作成して `saved` へ誤遷移する欠陥が閉じる。 |
| `Err(PermissionDenied)` / `Err(IoError)` / `Err(AlreadyExists)`（Stage 4 / Stage 5 / Stage 6 / Stage 7） | 現行: `saveState = "save_error"`（再試行／別名保存、`M` は Editor ＋ live 控え）。<br>ADR-041: `failed` で原本パスを収束再照会し、裏での削除・変更や Stage 7 `metadata` 失敗後の実盤も吸収 | 現行 `index.ts:989-990`: `save_error` に落とさず `conflict`（`incoming = B`）を維持し、差分の入口と `B` 照合を保つ。<br>ADR-041: `failed` で原本パスを収束再照会し実盤を反映 | **完全整合**。本 ADR が `&tmp` 消失の `NotFound` を `IoError` に分離することで、ADR-041 §2.5 の「一時ファイル消失を原本 `missing` と誤認しない」要件を Rust 側でも満たす。 |
| `Err(ExternalNotKept)` / `Err(ExternalTooLarge)`（Stage 1） | （発生しない） | `conflict`（`notKept` バナー表示、原本 `B` 未置換確定、`M` 保持）。ADR-041 行 #46 どおり削除通知先着があれば `missing` 優先 | **完全整合**。Stage 1 で確実に止まるため原本も `.tmp` も触らない。 |
| `Ok(DiskRevision)`（Stage 8 完了） | `answerWrite` → `verifying`（保留通知があれば `checkDisk`）→ `settleWrite` → `settled` → `clean`（追記あれば `dirty`） | 同左。部分決定（`composed: true`）の未表示本文は `unseen` 経由で I7 保護 | **完全整合**。 |

---

### 5. 反例探しの結果（`docs/playbooks/data-safety-pr.md` 手順 4・ORG-010）

元の issue #77（照合〜置換間の外部変更・外部削除）と同種の順序・失敗・OS 差異を 8 件洗い出し、§2.2 の全 19 行に当てはめて破綻がないことを確認した。

1. **`&tmp` だけ消失（アンチウイルス隔離・外部削除）して原本は残存している場合の `ReplaceFileW` `ERROR_FILE_NOT_FOUND` / Stage 4 `NotFound`**:
   - Stage 4 の `written` エラー変換（`map_temp_io_error`）と Stage 6 の `ERROR_FILE_NOT_FOUND` 後の原本実在再確認（`symlink_metadata(path)`）で、原本残存時は必ず `IoError` を返す（表 #9・#17）。`missing` 誤遷移を防ぐ。
2. **`ReplaceFileW` 切替に伴うロック時 OS エラーコード変化（`ERROR_ACCESS_DENIED` → `ERROR_SHARING_VIOLATION` (32) / `ERROR_UNABLE_TO_REMOVE_REPLACED` (1175)）**:
   - `PermissionDenied` へ正規化することで、既存テスト `ac_j_5_checked_rename_failure_preserves_original_and_cleans_temp` と UI のエラー分類を維持する（表 #16）。
3. **保存途中に原本が別名へ外部改名（`a.md → b.md`）された場合**:
   - 対象パス `a.md` からは `absent` と等価。H1 および Windows H2 で `NotFound` となり、旧名 `a.md` を無断再作成しない（表 #6・#11・#13）。
4. **同サイズ・同一 mtime で内容だけ外部変更された場合、または別内容を経由して同一内容に戻った場合**:
   - Stage 5 は `blake3` 内容ハッシュを正本として照合（U-028）。同サイズ・同 mtime でも内容差があれば必ず `Conflict`（表 #10）。
5. **置換成功直後の `std::fs::metadata(path)` 失敗（直後の外部削除・権限変更）**:
   - 「エラー＝未置換」を偽らない（§3.3 境界 3・表 #18）。上位 `SaveFlow::failed`（ADR-041）の原本再照会で実盤へ収束する。
6. **FAT32 / exFAT / SMB / 仮想 FS で `ReplaceFileW` が ACL・マージ失敗または `ERROR_NOT_SUPPORTED` を返す場合**:
   - `REPLACEFILE_IGNORE_MERGE_ERRORS | REPLACEFILE_IGNORE_ACL_ERRORS` を常に指定して FAT32/exFAT/SMB 互換を確保し、なお `ERROR_NOT_SUPPORTED` (50) / `ERROR_INVALID_FUNCTION` (1) を返す特殊 FS のみ Stage 5 再照合付き `std::fs::rename`（＋`restore_created`）へ限定フォールバックする（表 #14・§3.2）。
7. **一時ファイル名の衝突（同ナノ秒の並行保存・既存 `.tmp`）**:
   - `File::create_new(&tmp)` の排他作成と `created_temp` 判定により、他者の `.tmp` を絶対に消さない。さらに Stage 5 の原本照合を `written` より先に評価するため、衝突と原本競合・削除が重なっても `Conflict` / `NotFound` を優先する（表 #7・#8）。
8. **大きな入力（数万字〜数 MB）での性能影響**:
   - Stage 5 の単一ハンドル読取＋`blake3` ハッシュは線形かつ高速（数 MB でも数 ms オーダー）。`keep_before_overwrite` の `self_writes.last_written` 一致高速経路は維持するため、通常 autosave のディスク読取回数は増えない。PR 2/2 実装時に数万字・1 MB 級文書での実測保存時間を計測・記録する。

---

## 実装 PR（PR 2/2）での決定論的検証計画（G-002 / G-030 拡張）

時間待ち（`std::thread::sleep`）や壁時計に一切依存せず、`src-tauri/src/filesystem/atomic.rs` の内部テスト入口（`write_with_hooks`）に設けた同期点 **H1（`after_sync`）** と **H2（`before_replace`）** へコールバックおよび `std::sync::Barrier` を差し込んで、以下の Rust 単体・結合テストを固定する（`cargo test --locked`、G-002 / G-030 拡張）。

1. **ケース 1 — `sync_all` 完了後・置換直前（H1）の外部変更 `A → C`**:
   - `after_sync` コールバック／別スレッド＋`Barrier` で原本を `C` へ更新（同サイズ・同一 mtime 相当のケースも含む）。
   - 検証: 戻り値が `Err(NativeError::Conflict { .. })`、ディスクが `C` の正確なバイト列のまま、ディレクトリ内に `.tmp` 残存 0 件。
   - `save_checked` 結合テスト（通常保存 ＆ `keep_external: true`）でも、`self_writes` 未更新・`history` に `C` と `M` が未記録（Stage 1 通過分の `A`/`B` のみ維持）・原本 `C` 不変を検証。
2. **ケース 2 — `sync_all` 完了後・置換直前（H1）および最終照合後・置換直前（H2）の外部削除 `A → absent`**:
   - **H1（全 OS）**: `after_sync` で `std::fs::remove_file(&path)` → 戻り値が `Err(NativeError::NotFound { .. })`、原本不在維持（`!path.try_exists().unwrap()`）、`.tmp` 残存 0 件。
   - **H2（`#[cfg(windows)]`、`ReplaceFileW` の核心検証）**: Stage 5 の最終照合が `A` 一致で通過した**直後**、`before_replace` コールバック／`Barrier` で `std::fs::remove_file(&path)` → `ReplaceFileW` が失敗して戻り値が `Err(NativeError::NotFound { .. })`、原本不在維持（削除文書が復活しない）、`.tmp` 残存 0 件。
   - `save_checked` 結合テストでも `self_writes` 未更新・`history.after_save` 未記録・原本不在維持を検証。
3. **ケース 3 — 置換自体の失敗（権限制限／ロック／対象異常）**:
   - **H1 / H2（`#[cfg(windows)]`）**: `before_replace` で他ハンドルが `FILE_SHARE_READ` のみで原本を保持 → `ReplaceFileW` 失敗 → 戻り値が `Err(NativeError::PermissionDenied { .. })`、原本 `A` のバイト列不変、`.tmp` 残存 0 件。ロック解放後の同一 `expected` による再試行で保存成功・`.tmp` 残存 0 件。
   - 全 OS 共通の対象異常（置換先ディレクトリ化等）でも原本不変・`.tmp` 残存 0 件を維持。
4. **反例固定テスト（§5 由来）**:
   - **ケース 4（`&tmp` 消失の `NotFound` 非混同）**: H1 および H2 で原本 `path` を残したまま `&tmp` だけを削除 → 戻り値が `Err(NativeError::IoError { .. })`（`NotFound` ではない）、原本 `A` 不変、`.tmp` 残存 0 件。
   - **ケース 5（作成時刻保持・ADR-019）**: Windows の `expected = Some(...)` 上書き（`ReplaceFileW` 経路）で `metadata(path).created()` が保持されること。
   - **ケース 6（`watcher` / `SelfWrites` 整合）**: Windows `ReplaceFileW` による `save_checked` 成功後、`handle_events` が自己保存を外部変更や削除と誤認しないこと。
   - **ケース 7（性能確認・手順 4）**: 数万字（100 KB〜1 MB）のドキュメントで `write_atomic_checked` の処理時間を計測し、劣化がないことを確認。
5. **仕様・台帳の同期（PR 2/2 で実施）**:
   - 実装完了に合わせて本 ADR の Status を `Accepted` へ更新し、`.specs/domain/file-lifecycle.md` §5（Windows `ReplaceFileW` による H2 削除非復活の保証範囲更新と残る OS 境界）および `.specs/quality/guards.md`（G-002 / G-030 への新規テスト登録）を同期する。
