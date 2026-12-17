# GitHub Actions の Rust キャッシュ（Swatinem/rust-cache）の落とし穴

- 最終確認日: 2026-12-16

## 要点

- `Swatinem/rust-cache@v2` は完全一致（`full match: true`）すると Post ステップでキャッシュを上書き保存しない（`Cache up-to-date.`）。ジョブに新しい Cargo コマンド（例: `cargo clippy`）やプロファイル設定を足すときは、`key:` を更新して新しいキャッシュを作る必要がある。
- `Swatinem/rust-cache@v2` は実行時点で環境にある `CARGO_*` 変数をキーのハッシュに含める。`CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER=lld-link` のような環境変数は、必ず `Swatinem/rust-cache@v2` より**前**に設定する。
- `Swatinem/rust-cache@v2` は Post で `~/.cargo/registry/index` を掃除する。sparse index を別キャッシュする場合は、GitHub Actions の Post が逆順に走る性質を利用し、`actions/cache@v4` を `Swatinem/rust-cache@v2` より**後**に置く。
- `e2e:native` などの Windows デバッグビルドは `actions/cache@v4` で `src-tauri/target` を丸ごと保存すると `incremental/` や古い成果物で肥大化し、`rustc` 更新時に古いキャッシュへ当たって全再ビルドになる。`Swatinem/rust-cache@v2` + `CARGO_INCREMENTAL=0` + `CARGO_PROFILE_DEV_DEBUG=0` を使う。

## ハマりどころ

- **`Cache hit ... full match: true` なのに `cargo clippy` が毎回 70〜90 秒かけて全依存を再チェックする**: Clippy 導入前に作られたキャッシュに毎回当たり続け、Clippy の `rmeta` が一度も保存されていない。`Swatinem/rust-cache@v2` の `key:` を変えて作り直す。
- **`lld-link` を足したのに毎回全依存が再コンパイルされる**: `lld-link` の設定を `Swatinem/rust-cache@v2` の後ろに置くと、旧キャッシュ（`link.exe` 用）に完全一致したあとリンカが変わって全再ビルドになり、しかも保存もされない。設定ステップを `rust-cache` より前へ移す。
- **キャッシュヒットなのに `Updating crates.io index` で 15〜20 秒待つ**: `Swatinem/rust-cache@v2` が `registry/index` を消しているため。`registry/index` を `rust-cache` の後ろで `actions/cache@v4` に保存し、両方ヒット時のみ `CARGO_NET_OFFLINE=true` を設定すると 0 秒になる。

## 根拠

- PR #83（`AUTO-093`）
- `.github/workflows/ci.yml::clippy-debug0-v2`
- `.github/workflows/e2e.yml::e2e-native-debug0-v2`
