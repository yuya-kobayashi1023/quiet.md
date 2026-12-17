# 実アプリの E2E（npm run e2e:native）を、使っている画面のフォーカスを奪わずに回す

- 最終確認日: 2026-12-17

## 要点

- 手元で回す手順: `npm run e2e:native:build`（デバッグ版を e2e 設定でビルド）→ `npm run e2e:native`。
  1 本だけなら `npm run e2e:native -- e2e-native/external-open.spec.ts`、名前で絞るなら `-g "AC-L-14"`。
- 回している間も、ほかのアプリで作業を続けてよい。Quiet の窓は `focus: false` で作業域の外（x / y = -12000）に開き、前面に出ない。
  タスクバーにはアイコンが出るが、押さなくてよい。
- テストの入力・クリック・IME 合成は CDP でページへ直接送る。OS のキー入力ではないので、自分の打鍵はテストに混ざらず、テストの打鍵も自分の窓に入らない。
- 「窓を前に出す」動き（U-021 / ADR-018）は、E2E では OS の前面化をせず、アプリがページに残す回数（`focusRequests`）で確かめる（AUTO-110）。
- 前面化・OS 入力・クリップボードの API を e2e-native に書くと `npm run check:drift` が落ちる（G-027）。どうしても要るときは
  `scripts/test-exceptions.json` に `rule: "focus-steal"` と理由を書く。

## ハマりどころ

- **窓が画面に出てきて前面に来る** → 古いビルド（e2e 設定の `focus: false` が入る前）を動かしている。`npm run e2e:native:build` をやり直す。
- **`document.hasFocus()` で前面化を確かめたくなる** → Playwright は接続したページに `Emulation.setFocusEmulationEnabled` を掛けるので、どの窓でも true になる。前面化の判定には `focusRequests` を使う。
- **作業域の外の窓で描画やタイマーが止まる** → Chromium が窓を「隠れた」と判定するため。`tauri.e2e.conf.json` の `--disable-features` に `CalculateNativeWinOcclusion` を入れてある。`--disable-features` を 2 つに分けると最後の 1 つしか効かないので、1 つにまとめる（G-027 が検査する）。
- **「Quiet の Window が見つからない」で落ちる** → エラーに CDP の `/json/list` の中身が出る。アプリのページ（`http://tauri.localhost/…`、type が page）が無ければ WebView2 の起動そのものの問題。fixture は接続前にそのページを待つ（G-028）。
- **「前のテストの WebView2 が残っている」で落ちる** → 前の実行の `msedgewebview2.exe` が CDP のポート 9223 を握ったまま。`taskkill /im quiet-md.exe /t /f` で止める。
- **外から開いた .md が履歴の Workspace に切り替わらない（CI だけ）** → CI の一時フォルダは 8.3 形式（`C:\Users\RUNNER~1\…`）。設定へ直接書いた履歴のパスが、アプリが正規化した長いパスと一致しない。一時フォルダは fixture の `tempDir`（realpath で長い名前にする）で作る。
- **Recent の行が見えない** → Recent 区分は既定で畳まれている。「最近のファイル」を押して開いてから見る。
- **ビルドできない（`link.exe` が無い）** → MSVC リンカ（Visual Studio Build Tools の「C++ によるデスクトップ開発」）が要る。入れられない環境では、実アプリの確認は CI（`E2E` の `Playwright (実アプリ + 実ファイル IO)`）で行う。
- **E2E を回すと、打っている別のアプリで Alt を押したような動き（メニューにフォーカスが移る）が起きる** → tao の `set_focus` が前面化を拒まれたとき、
  Alt キーを `SendInput` で送って前面化の権限を奪っている。`set_focus` を直接呼ばず `window_focus::bring_to_front` を通す（e2e 設定では OS に触れない。G-027）。
- 別デスクトップ（`CreateDesktop`）や Windows Sandbox は使わない。前者は起動用のネイティブ補助が要り、後者は Windows Home では使えない（AUTO-110）。

## 根拠

- `IMPLEMENTATION-DECISIONS.md` の AUTO-110、`.specs/quality/guards.md` の G-027 / G-028、PR #82
- `src-tauri/tauri.e2e.conf.json::"focus": false`、`src-tauri/src/window_focus.rs::fn bring_to_front`、`e2e-native/fixtures.ts::focusRequests`
- tao の `set_focus`（Windows）は `SetForegroundWindow` を拒まれると Alt キーを `SendInput` で送る: tao 0.35 `src/platform_impl/windows/window.rs::force_window_active`
- SetForegroundWindow の制限: https://learn.microsoft.com/windows/win32/api/winuser/nf-winuser-setforegroundwindow
- `SW_SHOWNOACTIVATE`（表示するが active にしない）: https://learn.microsoft.com/windows/win32/api/winuser/nf-winuser-showwindow
- Windows Sandbox の対応エディション: https://learn.microsoft.com/windows/security/application-security/application-isolation/windows-sandbox/
- CDP の `Emulation.setFocusEmulationEnabled` と `Page.bringToFront`: https://chromedevtools.github.io/devtools-protocol/
