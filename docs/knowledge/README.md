# 技術ナレッジ

実際に起きたこと（PR・ADR・`IMPLEMENTATION-DECISIONS.md`）から取り出した技術の学びの索引。運用ルールは `AGENTS.md` §14。

- **1 件 1 ファイル。** 書き方は `_template.md` をコピーする。ファイル名は英小文字とハイフン（`tauri-window-state.md`）。
- 仕様の正本は `.specs/`、判断の記録は ADR / `IMPLEMENTATION-DECISIONS.md`。ここには「次に同じところを触る人がハマらないための要点」だけを書き、根拠へリンクする。
- PR で新しい学びがあれば、ここに足すか、PR 本文の「学び」欄に足さない理由を 1 行書く（`.github/pull_request_template.md`）。
- 各ファイルの「最終確認日」は、内容が今のコードに合うことを確かめた日。月次の棚卸し（`AGENTS.md` §10）で古いものを見直し、
  守る対象が消えたものは削除する。
- check-drift が見ること: 各ファイルに `- 最終確認日: YYYY-MM-DD` があること、この索引に全ファイルが載っていること。

## 索引

| ファイル | 何についてか |
|---|---|
| `tauri-window-state-emit-to.md` | Tauri の窓ごとの状態と `emit_to` / 窓単位の `listen`（#67） |
| `codemirror-ime-compose.md` | CodeMirror 6 と IME の compose（変換中の同期の抑止と確定時の同期。#58 / #71） |
| `webview2-e2e-cdp.md` | Windows の WebView2 実アプリ E2E と CDP ポート |
| `e2e-native-without-stealing-focus.md` | 実アプリの E2E を、使っている画面のフォーカスを奪わずに回す（#82） |
| `manual-save-e2e.md` | Ctrl+S と自動保存を切り分け、保存先の内容を確かめる（#74） |
| `recovery-snapshot-queue.md` | recovery snapshot の書き込みキュー、「補助機能は主機能を止めない」、控えの元の版（`base`）（#65 / #69 / #89） |
| `ruleset-up-to-date-and-id-collision.md` | ruleset の up-to-date 必須と、並行 PR での台帳 ID（G-NNN / AUTO-NNN）の衝突 |
| `msvc-linker-cargo-test.md` | MSVC リンカが無い環境では `cargo test` が CI でしか動かないこと |
| `ci-rust-cache-gotchas.md` | GitHub Actions の `Swatinem/rust-cache@v2`・`lld-link`・`registry/index` キャッシュの落とし穴（#83） |
| `conflict-diff-engine.md` | 競合時の差分の部品（`@codemirror/merge` を見送った理由、5 MB の計算時間、書記素単位の強調、遅延読み込みの大きさ。#90） |
| `retry-must-not-bypass-conflict.md` | 失敗バナーの「再試行」が競合の判定を迂回して dirty な本文を置き換えないこと（#92） |
| `conflict-decide-against-b.md` | 競合の比べる画面からの決定を見せた外部の版 B にだけ書くこと、重複通知を版全体で照合すること（v0.3.0 PR5、#116） |
| `compare-view-overlay.md` | 比べる画面を Editor の上に重ね、閉じたら元の画面に戻す（inert で覆う、StrictMode とフォーカス、Entry の残り。#93） |
| `lazy-loading-entry-budget.md` | 起動時の Entry JS（G-010）を増やさない遅延読み込みの規則（何を残し何を遅らせるか、`preloadable` と IME、Rolldown の共有チャンク、並行 PR での予算の取り合い。#84 / #87 / #89 / #95） |
| `quiet-notifications.md` | 静かな通知の作り方（ADR-036 の緊急度・バナーへの昇格・check-drift が止める抜け道。#86 / #87 / #92 / #94） |
| `review-order-post-merge.md` | 独立レビューはマージの前に終える（#88・#89 のマージ後レビューで見つかった穴、#111 のレビュー中のマージと追補 #115 / #118） |
| `independent-review-rounds-data-loss.md` | データ保全の PR で独立レビューの P1 が回ごとに出続けたら、旗を足さず状態機械にする（v0.3.0 PR5、#117） |
| `e2e-failure-wait-vs-save-bug.md` | 実アプリ E2E の失敗を保存の不具合と決める前に、テストの待ち方を切り分ける（#100、G-029） |
| `dom-control-scan.md` | 画面の操作要素を DOM から漏れなく数える（aria-hidden・onClick だけの要素・Shadow DOM、React のルートの空 onclick、E2E へ同じ関数を渡す。#111 / #115） |
| `e2e-deterministic-worker-checks.md` | E2E で壁時計タイマー閾値を使わず、Worker 退避を決定論的に確かめる（UI が固まらないことは検査できない。StrictMode 二重 `postMessage` 抑止、G-005 静的ガード） |
| `quiet-feedback-selection.md` | `QuietStatus` / `.status-cue` / `.is-quiet-flash` の使い分けと、通知を足すときの判断フロー（#94） |
| `screen-comparison-e2e.md` | 画面の見た目を E2E で比べて「何も足されていない」ことを確かめる（描画の揺れ、淡い塗り、一瞬の通知。#127） |
| `playwright-dev-server-reuse.md` | 手元の E2E が別の worktree の dev サーバー（5173 番）を再利用してしまう見分け方と避け方（#127） |
