# Quiet.md の NSIS 更新確認（v0.1.9 → リリース候補）

対象は製品版のユーザー単位インストール。実 PC にはインストールしない。Windows 11 x64 と WebView2 がある使い捨て VM に、テスト専用の標準ユーザーを用意する。個人データ、同期、共有フォルダ、クリップボード共有を持ち込まない。開始前に VM のチェックポイントを取る。未署名のため、組織の実行制限で拒否された場合は中断し、保護設定は変更しない。

## 成果物の照合

1. [v0.1.9](https://github.com/yuya-kobayashi1023/quiet.md/releases/tag/v0.1.9) の `Quiet_0.1.9_x64-setup.exe` と、更新先の NSIS を用意する。ビルドの実行 ID・コミット SHA・版・ファイル名と、ビルド側で計算した **exe 自体** の SHA-256 を記録する。Actions の ZIP は展開する。
2. VM 内の空の検査用フォルダに 2 本だけを置く。以下をそのフォルダで実行する。例の期待値は [v0.2.0](https://github.com/yuya-kobayashi1023/quiet.md/releases/tag/v0.2.0)（`96ecf5c`）の公開配布物。両版とも 2026-12-16 に取得したバイト列から計算し、GitHub Release の digest と照合した。インストール・更新の成否は未確認。別の候補を検査する場合は `$candidate` と `$expected` の両方をそのビルドの記録に合わせる。期待値がない、ファイルがない、またはハッシュが一致しない場合は起動しない。

```powershell
$ErrorActionPreference = 'Stop'
$candidate = '.\Quiet_0.2.0_x64-setup.exe'
$expected = 'a04c2de09a25e5db6aca1d7ea35fb6b03c448ca5fe40f03788b5cf2622909d4c'
$old = (Get-FileHash -LiteralPath '.\Quiet_0.1.9_x64-setup.exe' -Algorithm SHA256).Hash
$tested = (Get-FileHash -LiteralPath $candidate -Algorithm SHA256).Hash
if ($old -ne '2e19177638218f6bd591fdba951093d273702e9bebe9838eedd6e1a4a206375e') { throw '旧版が不一致' }
if ($expected -notmatch '^[0-9a-f]{64}$' -or $tested -ne $expected) { throw '候補が不一致' }
$old
$tested
```

## 同一ユーザーでの更新

1. VM 内で v0.1.9 をインストールし、起動したプロセスの実行パスとファイルの製品バージョンを確認する。テスト専用フォルダに日本語の `本文.md`（UTF-8 BOM、CRLF）、`ピン.md`、`保管.md` を作る。テーマと自動保存オフを設定し、ピン留めとアーカイブを各 1 件行う。`本文.md` を最後に開いて普通に終了し、引数なしで再起動して状態を確認する。
2. `本文.md` に固有の未保存文字列を追記する。自動保存オフのまま `%APPDATA%\com.quiet-md.app\recovery\*.json` に対象パスと追記が入ったことを確認し、VM 内のテスト用 Quiet の PID だけをタスクマネージャーで強制終了する。原本には追記がないことを確認する。全 Markdown の `Get-FileHash -Algorithm SHA256` の結果と、`settings.json`、`.quiet\workspace.json`、復元 JSON を VM 内の別フォルダに控える。ここでもチェックポイントを取る。
3. 同じユーザーで候補 exe を実行し、同じ場所へ上書き更新する。手動アンインストールやデータ削除はしない。引数なしで起動し、実際のプロセスの実行パスと製品バージョンが候補に一致し、前回のフォルダ・最終ノート・テーマ・自動保存・ピン・アーカイブが維持されたことを確認する。
4. 復元バナーと未保存の追記が表示されたら、**操作を選ぶ前に** 全 Markdown のハッシュを再照合する。Ctrl+S は復元の承認を兼ねるので押さない。確認を保留して通常終了し、引数なしで再起動して追記と原本のハッシュを再確認する。次に「復元した内容で続ける」を選び、Ctrl+S で保存する。追記は 1 回だけ、BOM・CRLF は維持、他のファイルは同一であること。通常終了・再起動後に同じ復元候補が出ないことを確認する。

## 判定と記録

Windows と WebView2 の版、両 exe の情報、更新前後のハッシュと各手順の結果を記録する。失敗や未実施はその段階を明記する。記録を残したら VM を破棄または初期状態に戻す。

公開対象の exe にも `Get-FileHash -Algorithm SHA256` を実行し、記録した `$tested` と一致して初めてそのファイルを検証済みとする。Release workflow（`.github/workflows/release.yml`）は exe が今回の 1 本だけであることを確かめて SHA-256 を記録したあと、同一実行の隔離 `windows-latest` VM 上で `scripts/verify-nsis-upgrade.mjs` による `v0.1.9` からのサイレント更新（`/S`）・本番識別子（`com.quiet-md.app`）の設定/メタデータ/復元候補/原本 SHA-256 不変・無改変本番バイナリの初回起動（EBWebView 初期化と `settings.json` の v0.1.9 引き継ぎ移行・終了後の原本不変）を自動検証し、公開直前にも同じ SHA-256 を再照合して 1 ビットでも違えば公開を止める（G-011 / G-013）。なお、本番ビルドは CDP を開かないため、画面 DOM 上の復元バナー・復元選択後の保存と再起動の通し確認は `e2e-native/recovery.spec.ts` で、対話ウィザードの UI・SmartScreen 警告は本手順書の手動確認で補う。`$expected` には Summary に残る SHA-256 を使う。dry-run と本番は別ビルドなので、手動確認で使う候補は確認したそのビルドの SHA-256 と照合する。公開済みの場合も配布資産の digest と照合し、不一致を報告する。
