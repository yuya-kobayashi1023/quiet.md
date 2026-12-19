# 静かな通知の作り方（ADR-036 の緊急度と、check-drift が止めるもの）

- 最終確認日: 2026-12-19

## 要点

- 通知は **緊急度で表示を決める**。`データが失われそう` は持続する Inline banner（`ProblemBanner`、`role="alert"`、色に頼らないアイコン、解消の導線）。
  `利用者の操作が必要` は Toast（`action_required`）かインライン表示。`知らせるだけ` は Toast を使わず、画面の変化そのもの・Status bar 端の約 2 秒の表示・
  Sidebar 行の明度遷移・`.sr-only` の polite ライブリージョンで伝える（ADR-036 §2）。
- `showToast` は `ToastRequest` 型で `urgency` を静的なオブジェクトリテラルで書く（G-004）。Toast の明示例外は「利用者の操作への直接の応答」の 2 か所だけ（読了時間・PDF 書き出し完了）。バナーの補足（`data_risk_supplement`）も固定の 2 か所（`handleProblem`・`closeDocument`）だけで、どちらも増やすには check-drift の許可リストを変える（#107）。
- 新しい `role="alert"` / `role="status"` / `aria-live` / `<dialog>` は許可一覧のファイル（インラインエラーは要素単位の許可）でしか書けない。
  スクリーンリーダー向けのライブリージョンは App 外側の 1 つ（集中表示でも消えない位置）にまとめる。
- 色・明度だけの表現は `知らせるだけ` に限る。明度の遷移でもコントラスト 4.5:1 を割らず、`prefers-reduced-motion` では動きを止める（§2.3）。

## ハマりどころ

- **check-drift が `showToast` で落ちる** → `urgency` が無い・変数で渡している・`info_only` を使っている。静かな表現に替える。`scripts/notification-exceptions.json` は縮小専用で、足すと落ちる。
- **`action_required` が「成功の経路」に置かれていると言われる** → else 節・否定の条件・`.then().catch()` の成功側に `actions` 無しで置いている。失敗の向きの分岐に移す（#92、AUTO-112）。
- **`showToast` を別名で呼ぶ・`setToast` を直に呼ぶ・スプレッド属性でロールを渡す** → いずれも抜け道として G-003 が止める（#92）。
- **`showToast` を渡す・持ち出すと落ちる** → 置けるのは、呼び出し・依存配列・同じ名前での受け渡しだけ。引数で渡す関数を増やすときは、受け取る側の引数も `showToast` と名付けて `PASS_TOAST_ALLOWLIST` に足す。`obj[name](...)` のように実行時の名前で呼ぶ形は、通知でなくても止まるので、静的な名前で分岐する（PR #121）。
- **Toast が決めた秒数より長く残る** → `useEffect` の依存に描画のたびに新しくなるコールバックがあると、再描画のたびにタイマーを張り直す。コールバックは ref で最新を呼び、依存は表示する内容だけにする。テストで余裕を持って時計を進めると隠れるので、1 ms 手前と時刻ちょうどで確かめる（PR #121）。
- **集中表示（zen）で通知が見えない／読み上げられない** → ライブリージョンを `zenMode` で隠れる要素の中に置いた。App 外側に置く（#94）。
- **3 秒の Toast で済ませていた失敗が、気づかれずにデータを失う** → 退避の失敗・外部変更の読み込み失敗・閉じる確認の登録失敗は持続するバナーへ昇格した（#87）。消えない・再試行できることを疑似時計で 10 秒進めて確かめる。

## 根拠

- ADR-036（`.specs/decisions/036-quiet-status-notifications.md`）、PR #86（ADR 承認）、#87（3 か所の昇格と AST の検査）、#92（抜け道の塞ぎ）、#94（`legacy_info_only` 13 件の移行）
- ガード G-003 / G-004 / G-025 / G-040、`IMPLEMENTATION-DECISIONS.md` AUTO-112
- `scripts/check-drift.mjs::ALLOWED_URGENCIES`、`scripts/notification-exceptions.json`、`src/ui/components/Banner.tsx::ToastRequest`
