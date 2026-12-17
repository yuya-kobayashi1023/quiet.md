# Windows の WebView2 E2E と CDP ポート

- 最終確認日: 2026-12-18

## 要点

- 実アプリの E2E（`e2e-native/`）は、デバッグ版の Quiet を起動し、WebView2 の DevTools Protocol（CDP）へ Playwright の `chromium.connectOverCDP` でつなぐ。
  WebdriverIO + tauri-driver は使わない（msedgedriver を WebView2 の版に合わせる手間が増えるだけ。AUTO-056）。
- CDP の口は `src-tauri/tauri.e2e.conf.json` の `additionalBrowserArgs` の `--remote-debugging-port=9223` で開く。
  `e2e-native/runtime.ts` の `CDP_PORT` と **必ず揃える**。
- E2E 用ビルドは identifier を `com.quiet-md.e2e` に差し替える。普段使いの Quiet の設定・single instance とぶつけないため。
- 接続は固定時間待ちにせず、`/json/list` に type が page でアプリの URL（`http://tauri.localhost/…`）の target が現れるまで poll してからつなぐ（G-028）。
  `/json/version` の応答だけでつなぐと、WebView2 の controller 作成と最初の画面遷移の前につないで窓を見失うことがある（run 49693843897）。
- 全テストの実行前に `playwright.native.config.ts` の `globalSetup`（`e2e-native/global-setup.ts`）が非フォーカス・画面外設定のバイナリを 1 回だけ起動してウォームアップし、正常終了（`code=0`）させて `%LOCALAPPDATA%\com.quiet-md.e2e\EBWebView` をクリーンにフラッシュする（G-028）。
  これにより、新品 CI VM の初回 WebView2 コールドスタート負荷を先頭テストから切り離し、全テストをウォーム状態から始める。
- 通常テストの後始末（`_session` の `finally`）はまずグレースフル終了（`.window-btn--close` → `code=0`）を試み、上限（5 秒）を超えたときだけ `taskkill /T /F` へフォールバックする。
  クラッシュ再現テスト（`crashAndRelaunch` / `restart("crash")`）だけ従来どおり即 `taskkill /T /F` を使う。
- 窓を前面に出さずに回す方法は `e2e-native-without-stealing-focus.md`。

## ハマりどころ

- **新品 CI VM の初回コールドスタート 30 秒超過と連鎖失敗（run 49832310511）**:
  - テスト間で消すのは Roaming 側の `%APPDATA%\com.quiet-md.e2e` だけで、`%LOCALAPPDATA%\com.quiet-md.e2e\EBWebView`（WebView2 User Data Folder）は共有される。
  - 新品の CI VM では `EBWebView` 初回生成と WebView2 Runtime の初回ロードが 30 秒を超えることがある。
  - 初期化途中でタイムアウトして `taskkill /T /F` すると、CDP ポート 9223 がまだ開いていないため `waitForPortClosed(9223)` が数 ms で素通りし、残存 `msedgewebview2.exe` と中途半端に壊れた `EBWebView` をそのまま次のテストへ引き継いで連鎖タイムアウト（`/json/list: []` のまま page が現れない）や後続テストの大幅遅延を起こす。
  - **防止策**: (1) `globalSetup` で初回コールドスタート専用の余裕（90 秒）を持って事前ウォームアップし、正常終了で `EBWebView` をフラッシュする（失敗時は完全クリーンアップ後に 1 回だけクリーン再試行）。(2) 起動失敗の `catch` 経路（`cleanupAfterStartupFailure`）では `taskkill /T /F` と `waitForPortClosed` に加え、`com.quiet-md.e2e` に属する残存 `quiet-md.exe` / `msedgewebview2.exe` をゼロまで終了させ、`%LOCALAPPDATA%\com.quiet-md.e2e\EBWebView` をリトライ付きで削除完了まで確認する（G-028）。
- **起動タイムアウト時に `quiet.log` が空・`exit: code=1` に見える**:
  - Tauri は config の `main` 窓（WebView2）生成を `.setup()` より先に行うため、WebView2 初期化中のタイムアウトではアプリログが 1 バイトも書かれない。`quiet.log` の `exit: code=1` はタイムアウト後の `taskkill /F` によるものでクラッシュではない。
  - 原因段階（Environment / Controller / Navigate / 早期終了）を 1 回の CI ログで即断できるよう、`connect()` 失敗時は `taskkill` 前に `/json/version` の応答有無・`/json/list` 最終値と状態遷移の経過 ms・`exited()`・`EBWebView` 存在有無・残存 `quiet-md.exe` / `msedgewebview2.exe` をエラーへ出力する。
- **再起動後にテストの時間切れとポート待ち超過が続く場合**（[PR #108 のトレース](https://github.com/yuya-kobayashi1023/quiet.md/actions/runs/50076384612/artifacts/17127028060)、#110）
  - まず `quiet.log` の終了と再起動の順序、`test.trace` の最後に完了しなかった操作、ブラウザ側の `*-trace.trace` の前後の DOM を照合する。今回は開くボタンの可視判定中に設定が復元され、クリック対象が消えていた。設定を読み込んで起動先が現在位置に出るのを待ってから開閉を判断する（#74）。
  - `launch()` の完了前でも fixture の終了処理は始まる。子プロセスは生成直後に登録する。終了済みの旧プロセスを渡すと、`gracefulClose` は新しい窓を閉じずにポートの停止だけを待つ（G-028）。
- CDP の口を持つのは子プロセスの `msedgewebview2.exe`。Quiet の親プロセスを止めても口はすぐには閉じない。
  次のテストを始める前に **口が閉じるまで poll して待つ**（`waitForPortClosed`）。待たないと前のテストのアプリにつながる。
- 起動が失敗したとき、CDP を待ち続けてタイムアウトするだけだと原因がわからない。プロセスの終了を見て、終了していたら即座にその理由で失敗させる。
- 普段使いの Quiet が開いていると、single instance の仕組みで E2E 用の起動が既存の窓へ吸われうる。identifier を分けているのはこのため。
- ポート番号を変えるときは、設定（`tauri.e2e.conf.json`）とテスト（`runtime.ts`）の片方だけ直すと「接続できない」で 30 秒待って落ちる。両方を同じ PR で直す。
  9222 は Chrome などのデバッグでよく使われるので、手元で別のブラウザが掴んでいないかも疑う。

## 根拠

- `IMPLEMENTATION-DECISIONS.md` AUTO-056、`.specs/quality/test-strategy.md`（E2E の 2 層）、ガード G-006 / G-027 / G-028
- `e2e-native/runtime.ts::export const CDP_PORT = 9223`、`e2e-native/global-setup.ts`、`e2e-native/fixtures.ts`、`playwright.native.config.ts::globalSetup`、`src-tauri/tauri.e2e.conf.json::--remote-debugging-port=9223`
- WebView2 のブラウザ引数: https://learn.microsoft.com/microsoft-edge/webview2/concepts/webview-features-flags
- Playwright `connectOverCDP`: https://playwright.dev/docs/api/class-browsertype#browser-type-connect-over-cdp
