# MSVC リンカが無い環境では cargo test が CI でしか動かない

- 最終確認日: 2026-12-16

## 要点

- Quiet の Rust 側は Windows では MSVC ツールチェーン（`x86_64-pc-windows-msvc`）でビルドする。`link.exe`（Visual Studio Build Tools の C++ ワークロード）が無いと、
  `cargo test` / `cargo clippy` / 実アプリのビルド（`npm run e2e:native:build`）はリンクで失敗する。
- エージェントの作業場の PC には MSVC リンカが無いことがある。その場合、**Rust のテスト・Clippy・実アプリ E2E は CI（Windows ランナー）でだけ確かめる。**
  PR 本文の「確かめたこと」に「CI でのみ確認」と明記し、CI の結果を見てから完了にする。
- フロントエンド（`npm run check` / `lint` / `check:drift` / `e2e`）は手元で通せる。

## ハマりどころ

- MinGW（`x86_64-pc-windows-gnu`）で代用すると、テスト用の Common Controls マニフェストや DLL の自動エクスポートの扱いが違い、追加の指定が要る（#65）。
  代用は手元の確認に留め、標準の Windows ビルドは CI に任せる。代用のための設定をリポジトリにコミットしない。
- 手元で Rust を一度も動かさずに push すると、CI の「Rust のテスト」で初めてコンパイルエラーがわかる。Rust を触った PR は、push 後に CI の Rust ジョブを最初に確認する。

## 根拠

- PR #65（「ローカルは MSVC リンカーがないため MinGW を使用し…標準の Windows ビルドは CI で確認する」）、PR #67（「ローカルに MSVC リンカが無いため cargo test と実アプリ E2E は CI でのみ確認」）
- `.github/workflows/ci.yml#rust`、ガード G-002 / G-022
- Rust の Windows 向け前提: https://rust-lang.github.io/rustup/installation/windows-msvc.html
