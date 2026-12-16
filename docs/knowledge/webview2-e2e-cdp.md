# Windows の WebView2 E2E と CDP ポート

- 最終確認日: 2026-12-17

## 要点

- 実アプリの E2E（`e2e-native/`）は、デバッグ版の Quiet を起動し、WebView2 の DevTools Protocol（CDP）へ Playwright の `chromium.connectOverCDP` でつなぐ。
  WebdriverIO + tauri-driver は使わない（msedgedriver を WebView2 の版に合わせる手間が増えるだけ。AUTO-056）。
- CDP の口は `src-tauri/tauri.e2e.conf.json` の `additionalBrowserArgs` の `--remote-debugging-port=9223` で開く。
  `e2e-native/fixtures.ts` の `CDP_PORT` と **必ず揃える**。
- E2E 用ビルドは identifier を `com.quiet-md.e2e` に差し替える。普段使いの Quiet の設定・single instance とぶつけないため。
- 接続は固定時間待ちにせず、`/json/list` に type が page でアプリの URL（`http://tauri.localhost/…`）の target が現れるまで poll してからつなぐ（G-028）。
  `/json/version` の応答だけでつなぐと、WebView2 の controller 作成と最初の画面遷移の前につないで窓を見失うことがある（run 49693843897）。
- 窓を前面に出さずに回す方法は `e2e-native-without-stealing-focus.md`。

## ハマりどころ

- CDP の口を持つのは子プロセスの `msedgewebview2.exe`。Quiet の親プロセスを止めても口はすぐには閉じない。
  次のテストを始める前に **口が閉じるまで poll して待つ**（`waitForPortClosed`）。待たないと前のテストのアプリにつながる。
- 起動が失敗したとき、CDP を待ち続けてタイムアウトするだけだと原因がわからない。プロセスの終了を見て、終了していたら即座にその理由で失敗させる。
- 普段使いの Quiet が開いていると、single instance の仕組みで E2E 用の起動が既存の窓へ吸われうる。identifier を分けているのはこのため。
- ポート番号を変えるときは、設定（`tauri.e2e.conf.json`）とテスト（`fixtures.ts`）の片方だけ直すと「接続できない」で 30 秒待って落ちる。両方を同じ PR で直す。
  9222 は Chrome などのデバッグでよく使われるので、手元で別のブラウザが掴んでいないかも疑う。

## 根拠

- `IMPLEMENTATION-DECISIONS.md` AUTO-056、`.specs/quality/test-strategy.md`（E2E の 2 層）、ガード G-006
- `e2e-native/fixtures.ts::const CDP_PORT = 9223`、`src-tauri/tauri.e2e.conf.json::--remote-debugging-port=9223`
- WebView2 のブラウザ引数: https://learn.microsoft.com/microsoft-edge/webview2/concepts/webview-features-flags
- Playwright `connectOverCDP`: https://playwright.dev/docs/api/class-browsertype#browser-type-connect-over-cdp
