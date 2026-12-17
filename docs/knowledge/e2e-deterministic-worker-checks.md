# E2E で壁時計タイマー閾値を使わず、Worker 退避を決定論的に確かめる（UI が固まらないことは別）

- 最終確認日: 2026-12-17

## 要点

- ブラウザ版 E2E（`e2e/`）は `ubuntu-latest`（2 vCPU）で `workers: 4` 並列 ＋ `video: "retain-on-failure"` ＋ `vite dev` のオンデマンド変換と共存する（#83）。`setInterval` + `performance.now()` の壁時計遅延閾値（`< 100ms` 等）は、OS スケジューラ待ち・GC・`lazy()` 初回読込で容易に跳ねてフレークし、逆に閾値を緩めると真のメインスレッド閉塞を見逃す。
- `AC-T-13` のような「重い計算中も UI を固めない」要件は、壁時計 ms を使わないと一部しか検査できない。決定論的に確かめられるのは次の 3 層まで:
  1. **静的ガード**（`check-drift.mjs` §10、G-005）: `e2e/` での壁時計・固定タイマー API 禁止と、`src/` 本体から重い差分関数（`computeConflictDiff` / `buildCompareModel`）を直接呼ばせない・`compute-compare.ts` が module Worker を起動する保証。
  2. **単体テスト**（`compute-compare.test.ts`）: Worker 委譲・React `StrictMode` 同一ターン abort での二重 `postMessage` 抑止・計算中 abort 時の `terminate()` と次回 Worker 再起動。
  3. **E2E の因果順序検証**（`e2e/compare-view.spec.ts::AC-T-13`）: テスト側からの透過的な `Worker` 観測と `page.on("worker")` で実 Worker 実行（サイレントフォールバック無し）を確認し、「結果を受け取る前（`data-status="computing"` のまま）に `Esc` で閉じて Editor へ入力できる」ことと「5 MB 差分の実 Worker 完了」を検証する。テスト側は結果の配送を保留するだけなので、Worker がまだ計算中かどうかは確かめていない。
- **この 3 層では「UI が固まらない」ことは検査できない**。操作の順序の検査は、UI thread が止まっていても、止まった分だけ待たされて通る。PR #101 の独立レビューでは、計算中にメインスレッドを 200ms ずつ止め続ける退行を入れると、旧 E2E（壁時計）は 3/3 で失敗し、新 E2E は 3/3 で通った。`CompareView` などメインスレッド側の重い処理は、差分を触る PR のレビューと実機で確かめる。

## ハマりどころ

- **run `49979396688` att.1 の実測**: `AC-T-13` が `遅れ（大きい順）: 191, 173, 14, 10, 2ms`（`sorted[1] = 172.5ms >= 100ms`）で落ちたが、trace を照合すると Worker 計算中（770ms）の最大遅延は `9.9ms`（中央値 `0.0ms`）だった。2 回のスパイクはどちらも差分計算本体ではなく、(1) `CompareView` マウント前の `lazy()` 読込・5 MB 文字列生成直後の GC・4 worker 競合（`172.5ms`）、(2) マウント直後の React `StrictMode` 二重 `useEffect` による 5 MB × 2 文字列の同期 `postMessage` 二重直列化（`191.0ms`）だった。
- **`React.StrictMode` × 巨大 `postMessage`**: `useEffect` 内で同期的に `worker.postMessage(job)` を呼ぶと、開発時の `StrictMode`（付ける → 外す → 付け直す）で 5 MB × 2 の構造化クローンが 2 回走り、Worker 側も破棄される 1 回目の 5 MB 差分を計算して時間を倍にする。`await Promise.resolve()` で 1 マイクロタスク待ってから `signal.aborted` を確認するだけで、同一ターン内の同期 abort は送信前に弾ける。
- **計算中 abort での Worker 残留**: `abort` 時にイベントリスナーだけ外すと、中断した 5 MB 計算が Worker キューを占有し続ける。`target.terminate()` してキャッシュを `null`（恒久フォールバック）ではなく `undefined`（次回再生成）へ戻す。
- **5 MB 文字列の `split("\n")`**: 装飾構築（`CompareView.tsx::staticDecorations`）で `model.text.split("\n")` するとメインスレッドで約 10 万行分の文字列配列を複製する。`indexOf("\n", offset)` で改行位置だけ走査すれば余分な割り当てを避けられる。

## 根拠

- GitHub Actions run `49979396688` attempt 1（`Playwright (vite dev)` job `154056574750`、`trace.zip`）
- PR #83（`ubuntu-latest` 2-vCPU + `workers: 4`）、PR #93（比べる画面）、ADR-038 §2、AC-T-13、G-005
- `src/features/compare/compute-compare.ts`、`src/features/compare/compute-compare.test.ts`、`e2e/compare-view.spec.ts::AC-T-13:`、`scripts/check-drift.mjs::ブラウザ E2E の決定論性と差分計算の Worker 退避`
