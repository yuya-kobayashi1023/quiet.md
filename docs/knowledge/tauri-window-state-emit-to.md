# Tauri の窓ごとの状態と emit_to

- 最終確認日: 2026-12-16

## 要点

- Quiet は複数の窓で別々のフォルダを開ける。Workspace root・許可した単体ファイル・watcher は **窓ごとの `WindowState`** に持ち、
  IPC は **呼び出し元の窓**（`tauri::Window` / `WebviewWindow` 引数）から状態を引く。引数で別の窓を指定させない。
- 外部変更の通知は `emit` ではなく **`emit_to(窓の label, …)`** で、その Workspace を開いた窓にだけ送る。
- フロントエンドは `listen`（アプリ全体）ではなく **`getCurrentWindow().listen`** で自分宛だけを購読する。
- 自己保存の記録（自分の保存で watcher が鳴ったのを無視するため）は、同じフォルダを 2 窓で開けるのでプロセスで共有したままにする。
- 窓が破棄されたら、その窓の状態と watcher を解放する。

## ハマりどころ

- プロセスに 1 つの `State<Mutex<…>>` に root と watcher を置くと、別窓で別フォルダを開いた瞬間に上書きされる。
  症状は「元の窓の自動保存が範囲外として拒否されて止まる」「元の窓に外部変更が届かない」。単一窓のテストでは再現しない（監査 4）。
- `emit` で全窓に送ると、他の窓のファイルの変更通知まで受け取り、関係ない文書が読み直し・競合扱いになりうる。
- 確かめるには 2 窓・別フォルダの実アプリ E2E が要る（`e2e-native/new-window.spec.ts`）。Rust 単体テストでは窓ごとの独立と破棄時の解放を見る。

## 根拠

- PR #67、`IMPLEMENTATION-DECISIONS.md` AUTO-073、ガード G-026、ADR-018（Context の「プロセスに 1 つ」の制約を解消）
- `src-tauri/src/commands/mod.rs::fn window_scopes_are_independent_and_released_on_destroy`
- Tauri 2 の Events（`emit_to` / `Window::listen`）: https://v2.tauri.app/develop/calling-frontend/
