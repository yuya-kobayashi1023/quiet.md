# ADR-036 — 状態変化の静かな伝え方と通知の統一ルール（IDEA-004）

Status: 提案

## 背景

`IDEA-004`（`.specs/ideas/ideas.md`、第 1 回アイデア会にて v0.3.0 候補として採用）では、
「緊急でない状態変化は注意を奪う通知にせず、周囲の微細なトーン変化として視界の端に置く」という統一ルールの導入が提案された。

Quiet は `principles.md` §1「Quiet by default」、§4「Feedback should be local」、§9「Accessibility is not optional」、§11「Features grow, the screen stays quiet」および `ADR-003`（Dirty dot）・`U-022`（Inline banner）・`U-026`（Status bar 上の Toast 1 種類）を基準としている。
しかし実際の実装を棚卸しすると、ファイル操作や表示切替、オンデマンド照会など緊急度の低い「知らせるだけ」の出来事にも `showToast` が広がっており、画面左下へポップアップが頻繁に現れる状態になっている。
一方で、データ消失リスクに関わる一部の失敗経路が 3 秒で消える Toast に留まっている箇所も見つかった。

本 ADR は、まず現行コード（`origin/master` 時点）の通知・状態表示を全件棚卸しし、緊急度 3 区分ごとの表示ルールと、将来の退行を機械的に止める決定論的ガードの設計を提案する。
**本 ADR は提案段階であり、ルール違反箇所の是正およびガードの実装は、本 ADR の承認後に別 PR で行う。**

---

## 1. 棚卸し（現行 `src/` の全通知・状態表示箇所）

`src/` 配下（テストファイルを除く）で、アプリが利用者へ状態変化・エラー・完了結果を伝える全 **73 箇所** を棚卸しした。
緊急度は以下の 3 区分で分類している。

- **`データが失われそう`**: 未保存本文の消失・上書き・不整合・保護機能（退避/終了確認）の破綻につながり得る状態
- **`利用者の操作が必要`**: 操作の失敗・前提条件の不足・入力エラー・確認モーダル代替の取り消し（Undo）や直後の操作導線など、利用者の判断や再操作が要る状態
- **`知らせるだけ`**: 正常完了の報告、設定トグル、補助情報の表示、受動的な状態変化など、利用者が今すぐ手を止めて対処する必要がない状態

| 場所（ファイル:行） | きっかけ | 今の出し方 | 緊急度 |
|---|---|---|---|
| `src/ui/components/Banner.tsx:21-44`（描画 `src/app/App.tsx:1511,1624` / 生成 `src/services/document-service/index.ts:574,674-677,711-716`） | 外部変更との競合（編集中に外部変更・保存時照合の競合・再変更） | バナー（Inline banner、`role="alert"`、警告アイコン＋文言＋解消ボタン） | `データが失われそう` |
| `src/ui/components/Banner.tsx:21-44`（描画 `src/app/App.tsx:1511,1624` / 生成 `src/services/document-service/index.ts:577`） | 自動保存・手動保存の失敗（権限拒否・IO エラー等） | バナー（Inline banner、`role="alert"`、警告アイコン＋文言＋再試行/別名保存/閉じる） | `データが失われそう` |
| `src/ui/components/Banner.tsx:21-44`（描画 `src/app/App.tsx:1511,1624` / 生成 `src/services/document-service/index.ts:576,690-693`） | 開いているファイルがエディタ外で削除された | バナー（Inline banner、`role="alert"`、警告アイコン＋文言＋コピー保存/閉じる） | `データが失われそう` |
| `src/ui/components/Banner.tsx:21-44`（描画 `src/app/App.tsx:1511,1624` / 生成 `src/services/document-service/index.ts:45-47,183,232,348`） | クラッシュ復元候補の検出・離脱時の退避失敗（ADR-035） | バナー（Inline banner、`role="alert"`、警告アイコン＋文言＋続ける/ファイルに戻す） | `データが失われそう` |
| `src/features/shell/use-document-close.tsx:48-75` | 保存失敗・競合・外部削除のままノートまたはウィンドウを閉じようとした | ダイアログ（`<dialog>` モーダル、キャンセル/破棄して閉じる/別名保存。別名保存失敗時は内包 `<p role="alert">` `:63`） | `データが失われそう` |
| `src/features/shell/use-document-close.tsx:100` | 「破棄して閉じる」の実行中に退避（snapshot 保存）へ失敗し、ノートを開いたまま中断した | Toast（アクションなし、3 秒） | `データが失われそう` |
| `src/features/shell/use-document-close.tsx:113` | ウィンドウ終了時の保存確認リスナー登録に失敗した | Toast（アクションなし、3 秒） | `データが失われそう` |
| `src/app/App.tsx:255`（発信元 `src/services/document-service/index.ts:49,525`） | 保存前のクラッシュ復元用スナップショット更新に失敗した（原本保存は継続） | Toast（アクションなし、3 秒） | `データが失われそう` |
| `src/app/App.tsx:494` | 外部変更イベント受信後の読み込み（`handleExternalChange`）に失敗した | Toast（アクションなし、3 秒） | `データが失われそう` |
| `src/app/App.tsx:1360` | 問題バナー上の操作（競合解消・コピー保存・退避/取り消し）に失敗した | Toast（アクションなし、3 秒。元バナーは残したまま） | `データが失われそう` |
| `src/features/sidebar/Sidebar.tsx:100,103-105`（利用 `:163,209`） | 開いている文書が保存異常（`save_error` / `conflict` / `missing`）になった | 点（ファイル名右端 6px 円 `.save-dot--problem`、`--error`、`aria-label`。`ProblemBanner` と併用） | `データが失われそう` |
| `src/app/App.tsx:318` | 履歴から開いた Workspace フォルダが見つからず、履歴から削除した | Toast（アクションなし、3 秒） | `利用者の操作が必要` |
| `src/app/App.tsx:345` | 外部起動ファイルが属する Workspace への切替に失敗した | Toast（アクションなし、3 秒） | `利用者の操作が必要` |
| `src/app/App.tsx:394` | 起動時（関連付け・CLI・New Window）に指定ファイルを開けなかった | Toast（アクションなし、3 秒） | `利用者の操作が必要` |
| `src/app/App.tsx:432` | 実行中に外部から渡されたファイルを開けなかった | Toast（アクションなし、3 秒） | `利用者の操作が必要` |
| `src/app/App.tsx:454` | Markdown ファイル・フォルダ以外がドロップされ拒否された | Toast（アクションなし、3 秒） | `利用者の操作が必要` |
| `src/app/App.tsx:690` | サイドバー等からワークスペース内ノートを開けなかった | Toast（アクションなし、3 秒） | `利用者の操作が必要` |
| `src/app/App.tsx:699` | 本文内の相対 `.md` リンク先がワークスペースに見つからない | Toast（アクションなし、3 秒） | `利用者の操作が必要` |
| `src/app/App.tsx:713` | 最近のファイルが見つからず、履歴から削除した | Toast（アクションなし、3 秒） | `利用者の操作が必要` |
| `src/app/App.tsx:716` | 最近のファイルの読み込みに失敗した（`NOT_FOUND` 以外） | Toast（アクションなし、3 秒） | `利用者の操作が必要` |
| `src/app/App.tsx:729` | ファイル選択ダイアログ（Ctrl+O）で選んだファイルを開けなかった | Toast（アクションなし、3 秒） | `利用者の操作が必要` |
| `src/app/App.tsx:740` | Workspace 未選択の状態で「新規ノート」を実行した | Toast（アクションなし、3 秒） | `利用者の操作が必要` |
| `src/app/App.tsx:751` | 新規ノートの作成に失敗した | Toast（アクションなし、3 秒） | `利用者の操作が必要` |
| `src/app/App.tsx:760` | ノートを開いていない状態で画像を貼り付けようとした | Toast（アクションなし、3 秒） | `利用者の操作が必要` |
| `src/app/App.tsx:769` | 貼り付けた画像の保存に失敗した | Toast（アクションなし、3 秒） | `利用者の操作が必要` |
| `src/app/App.tsx:782` | フォルダ選択ダイアログから Workspace を開けなかった | Toast（アクションなし、3 秒） | `利用者の操作が必要` |
| `src/app/App.tsx:797` | Workspace 履歴からフォルダを開けなかった（`NOT_FOUND` 以外） | Toast（アクションなし、3 秒） | `利用者の操作が必要` |
| `src/app/App.tsx:825` | Workspace 履歴の右クリック操作に失敗した | Toast（アクションなし、3 秒） | `利用者の操作が必要` |
| `src/app/App.tsx:958` | ファイル 1 件をアーカイブした（確認モーダル代替の取り消し導線） | Toast（`元に戻す` アクション付き、6 秒） | `利用者の操作が必要` |
| `src/app/App.tsx:977` | ファイル 1 件の右クリック操作に失敗した | Toast（アクションなし、3 秒） | `利用者の操作が必要` |
| `src/app/App.tsx:996` | 複数選択したファイルをまとめてアーカイブした（取り消し導線） | Toast（`元に戻す` アクション付き、6 秒） | `利用者の操作が必要` |
| `src/app/App.tsx:1034` | 複数選択の右クリック操作に失敗した | Toast（アクションなし、3 秒） | `利用者の操作が必要` |
| `src/app/App.tsx:1073` | 最近のファイルの右クリック操作に失敗した | Toast（アクションなし、3 秒） | `利用者の操作が必要` |
| `src/app/App.tsx:1148` | ノート未選択の状態で「PDF を生成」を実行した | Toast（アクションなし、3 秒） | `利用者の操作が必要` |
| `src/app/App.tsx:1161` | PDF の書き出しに失敗した | Toast（アクションなし、3 秒） | `利用者の操作が必要` |
| `src/app/App.tsx:1164` | PDF の書き出しが完了した（直後の閲覧・保存先確認の導線） | Toast（`開く` / `フォルダを開く` アクション付き、6 秒） | `利用者の操作が必要` |
| `src/app/App.tsx:1169` | 書き出した PDF を OS 既定アプリで開けなかった | Toast（アクションなし、3 秒） | `利用者の操作が必要` |
| `src/app/App.tsx:1175` | 書き出した PDF の保存先フォルダを開けなかった | Toast（アクションなし、3 秒） | `利用者の操作が必要` |
| `src/app/App.tsx:1205` | ノート未選択の状態で「文字数と読了時間」を実行した | Toast（アクションなし、3 秒） | `利用者の操作が必要` |
| `src/app/App.tsx:1400` | クラッシュ復元候補を「ファイルの内容に戻す」で退避した（取り消し導線） | Toast（`元に戻す` アクション付き、6 秒） | `利用者の操作が必要` |
| `src/features/editor/EditorContextMenu.tsx:128`（定義 `:146,153,159` / `src/app/App.tsx:1723` 経由） | エディタ右クリックからの切り取り・コピー・貼り付けに失敗した | Toast（アクションなし、3 秒） | `利用者の操作が必要` |
| `src/app/App.tsx:1544`（設定元 `:848`） | タイトル欄からの Rename に失敗した（不正名・重複・IO エラー） | インライン表示（タイトル直下 `<p className="title-error">`） | `利用者の操作が必要` |
| `src/features/frontmatter/Metadata.tsx:80,110-112,170` | YAML Front Matter に構文エラーがあり Fields 同期を停止した（U-017） | インライン表示（見出し `YAML エラー`＋展開内の説明・詳細メッセージ） | `利用者の操作が必要` |
| `src/features/settings/SettingsModal.tsx:236` | エクスプローラー右クリックメニュー登録の更新に失敗した | インライン表示（設定行直下 `<p className="settings-note" role="alert">`） | `利用者の操作が必要` |
| `src/features/editor/TableDialog.tsx:227,229`（設定元 `:66,83-85,215`） | テーブル編集でセル上限超過・非対応表・本文更新による適用不可 | ダイアログ内インライン表示（`<p role="alert">`） | `利用者の操作が必要` |
| `src/app/App.tsx:1645-1664` | ノート未選択、または Workspace 未選択 | インライン表示（ペイン中央の空状態案内とボタン） | `利用者の操作が必要` |
| `src/features/search/SearchAllPanel.tsx:272-275` | ワークスペース全文検索で Workspace 未選択、または検索失敗 | インライン表示（検索パネル内 `.search-all-status`、`aria-live="polite"`） | `利用者の操作が必要` |
| `src/app/App.tsx:815` | Workspace 履歴の右クリック「パスをコピー」が完了した | Toast（アクションなし、3 秒） | `知らせるだけ` |
| `src/app/App.tsx:947` | ファイル 1 件の「複製」が完了した | Toast（アクションなし、3 秒） | `知らせるだけ` |
| `src/app/App.tsx:951` | ファイル 1 件の「パスをコピー」が完了した | Toast（アクションなし、3 秒） | `知らせるだけ` |
| `src/app/App.tsx:965` | ファイル 1 件をアーカイブから戻した | Toast（アクションなし、3 秒） | `知らせるだけ` |
| `src/app/App.tsx:969` | ファイル 1 件をピン止めした | Toast（アクションなし、3 秒） | `知らせるだけ` |
| `src/app/App.tsx:973` | ファイル 1 件のピン止めを外した | Toast（アクションなし、3 秒） | `知らせるだけ` |
| `src/app/App.tsx:1005` | 複数ファイルをまとめてアーカイブから戻した | Toast（アクションなし、3 秒） | `知らせるだけ` |
| `src/app/App.tsx:1011` | 複数ファイルをまとめてピン止めした | Toast（アクションなし、3 秒） | `知らせるだけ` |
| `src/app/App.tsx:1017` | 複数ファイルのピン止めをまとめて外した | Toast（アクションなし、3 秒） | `知らせるだけ` |
| `src/app/App.tsx:1027` | 複数ファイルの「パスをコピー」が完了した | Toast（アクションなし、3 秒） | `知らせるだけ` |
| `src/app/App.tsx:1060` | 最近のファイルの「パスをコピー」が完了した | Toast（アクションなし、3 秒） | `知らせるだけ` |
| `src/app/App.tsx:1191` | フォーカスモード・タイプライターモード・集中表示を ON/OFF 切替した（ADR-034） | Toast（アクションなし、3 秒） | `知らせるだけ` |
| `src/app/App.tsx:1219` | コマンドパレットから「文字数と読了時間」を表示した（IDEA-003 / AC-C-27） | Toast（アクションなし、3 秒） | `知らせるだけ` |
| `src/app/App.tsx:1372` | 問題バナーから「コピーを保存」「名前を付けて保存」が完了した | Toast（アクションなし、3 秒） | `知らせるだけ` |
| `src/features/sidebar/Sidebar.tsx:98-108`（利用 `:163,209`） | 開いている文書が未保存（`dirty` / `saving` / `recovered`）になった | 点（ファイル名右端 6px 円 `.save-dot`、`--accent`、`aria-label`） | `知らせるだけ` |
| `src/features/sidebar/Sidebar.tsx:609` | サイドバー折りたたみ（Rail）時に未保存・異常の文書がある | 点（ノートアイコン右上 5px 円 `.rail-dot`） | `知らせるだけ` |
| `src/features/shell/TopBar.tsx:117` | 開いている文書が `clean` 以外（未保存・保存中・異常・復元中） | 点（Breadcrumb 末尾 6px 円 `.breadcrumb-dot`、`--accent`、`aria-label="未保存"`） | `知らせるだけ` |
| `src/services/document-service/index.ts:551-555` | 自動保存・手動保存が成功し `clean` へ戻った | 表示なし（Dirty dot の消滅のみ） | `知らせるだけ` |
| `src/services/document-service/index.ts:653-655` | `clean` 状態で外部変更を検知し自動再読込した | 表示なし（無音で再読込、カーソル・スクロール位置を保持） | `知らせるだけ` |
| `src/features/preview/Preview.tsx:154-173`（CSS `src/features/preview/preview.css:232-240`） | Preview 内コードブロックのコピーが完了した | インライン表示（Copy アイコン → Check アイコン＋`--accent`、1.5 秒） | `知らせるだけ` |
| `src/features/settings/SettingsModal.tsx:183-185`（制御 `:85-89`） | 設定モーダル内で設定項目を変更し保存した | インライン表示（モーダル右上「設定を保存しました」、`--success`、1.1 秒不透明度フェード、`aria-live="polite"`） | `知らせるだけ` |
| `src/features/shell/TopBar.tsx:274-294` | カーソル位置・文字数/語数・文字コード・改行コード・タブ幅の変化 | ステータスの文字（Status bar 常設、`--text-subtle` 11.5px 等幅） | `知らせるだけ` |
| `src/features/search/FindBar.tsx:98-100` | 文書内検索（Ctrl+F）の一致件数・現在位置の変化 | インライン表示（Find bar 内 `0件` / `1/5`、`aria-live="polite"`） | `知らせるだけ` |
| `src/features/search/SearchAllPanel.tsx:276-286` | ワークスペース全文検索の文字数不足・検索中・一致件数・一致なし | インライン表示（検索パネル内 `.search-all-status`、`aria-live="polite"`） | `知らせるだけ` |
| `src/features/toc/TocPopover.tsx:113` | 目次を開いたときに本文に見出しが 0 件 | インライン表示（Popover 内空状態メッセージ） | `知らせるだけ` |
| `src/features/command-palette/CommandPalette.tsx:134` | コマンドパレットで一致する候補が 0 件 | インライン表示（パレット内空状態メッセージ） | `知らせるだけ` |

内訳:
- `データが失われそう`: **11 箇所**（バナー 4、ダイアログ 1、保存異常ドット 1、Toast 5）
- `利用者の操作が必要`: **36 箇所**（Toast 30、インライン表示 6）
- `知らせるだけ`: **26 箇所**（Toast 14、点 3、無音 2、インライン/ステータス文字 7）
- 合計: **73 箇所**（うち `showToast` 呼び出し経路は 49 箇所）

---

## 2. ルール案（緊急度ごとの表示基準）

### 2.1 緊急度別の表示ルール

| 緊急度 | 目的 | 許可する出し方 | 禁止すること | 文言・見た目の基準 |
|---|---|---|---|---|
| **`データが失われそう`** | 利用者がデータを失う前に確実に気づかせ、選択させる | Editor / Preview 上部の Inline banner（`ProblemBanner`、`role="alert"`、手動解消まで維持）、または保存失敗時の終了確認ダイアログ（`CloseDialog`）。補助として Sidebar のエラー色ドット（`.save-dot--problem`）を併用可 | **Toast だけで済ませること**（自動消滅で気づかれない。U-026）。色だけの表現。作業を止める不要な Modal（終了時を除く。U-022） | 警告アイコン＋「何が起きたか」「ファイルは無事か」「次に選べる操作」を簡潔に並べる。選択するまで消さない |
| **`利用者の操作が必要`** | 操作が通らなかった理由や、直後の取り消し・閲覧導線を明示する | 1. まず操作箇所の直下のインライン表示（タイトル欄・Metadata・Settings・検索パネル・ダイアログ内）。<br>2. 操作元が閉じてしまう経路（Context Menu・Command Palette・ドロップ・外部起動・確認モーダル代替の Undo 等）に限り Status bar 上の Toast（U-026）を許可 | 常設 UI や新しい通知領域を増やすこと。原因を書かない曖昧な文言 | 「何が起きなかったか / 何をしたか」と「次の行動（再操作 / `元に戻す` / `開く`）」を 1〜2 文で書く。エラー系は `role="alert"` を付与し、色だけに依存しない |
| **`知らせるだけ`** | 書く手と視線を止めずに、視界の端で状態変化が起きたことだけを静かに伝える | 1. 既存要素の**色の濃さ（明度・不透明度）の一時的な遷移**（例: `--text-subtle` → `--text-primary` → `--text-subtle`）。<br>2. **小さな点**（5〜6px の dot、Dirty dot 等）。<br>3. 操作元自体の静かな変化（Sidebar 行の移動・ピンアイコン変化、コードコピーの Copy→Check 切替、`SettingsModal` 内のローカル不透明度フェード、Status bar 等の受動的インライン更新） | **Toast・ポップアップ・バナーの新設および利用。** `Saved` 文字列の本文画面への常時表示（ADR-003）。派手な動き（バウンス・グロー・全面フェード。`design-system.md` §9） | 既存トークンの範囲で表現し、新しい強い色を増やさない。自動保存完了は Dirty dot の消滅のみとする。`clean` 時の外部変更再読込は基本無音とし、示す場合も Breadcrumb 等の微細な明度遷移に留める |

### 2.2 本ルールに違反する現行箇所（別 PR で段階的に是正）

#### (A) 過剰通知: `知らせるだけ` なのに Toast を使っている **14 箇所**

以下はすべて本ルールに違反する。**本 PR ではアプリケーションコードを変更せず、ADR 承認後の別 PR で段階的に是正する。**

| # | 場所（ファイル:行） | 今の出し方 | 違反理由 | 別 PR での是正方向（案） |
|---|---|---|---|---|
| 1 | `src/app/App.tsx:815` | Toast「パスをコピーしました」 | `知らせるだけ` に Toast を使用（`interactions.md` §16 にも反する） | Toast を廃止し、操作対象行または Status bar の微細な明度遷移＋視覚非表示 `aria-live` 読み上げへ |
| 2 | `src/app/App.tsx:947` | Toast「`${doc.filename} を複製しました`」 | 同上（Sidebar に新しい行が出現して結果が見える） | Toast を廃止し、新規出現行の控えめな明度フェードのみにする |
| 3 | `src/app/App.tsx:951` | Toast「パスをコピーしました」 | 同上（#1 と同じ） | #1 と同じ方式へ統一 |
| 4 | `src/app/App.tsx:965` | Toast「`${doc.filename} を戻しました`」 | 同上（Notes 側へ戻る変化が見える。Undo アクションも無い） | Toast を廃止し、移動先行の静かな出現トーン遷移のみにする |
| 5 | `src/app/App.tsx:969` | Toast「`${doc.filename} をピン止めしました`」 | 同上（行が先頭へ移りピンアイコンへ変わる） | Toast を廃止し、行のピンアイコンと微細なトーン遷移で伝える |
| 6 | `src/app/App.tsx:973` | Toast「`${doc.filename} のピン止めを外しました`」 | 同上（ピンアイコン解除と位置戻りで結果が見える） | Toast を廃止し、行自体の変化のみで伝える |
| 7 | `src/app/App.tsx:1005` | Toast「`${targets.length} 件を戻しました`」 | 同上（#4 の複数件版） | Toast を廃止し、一覧変化のみで伝える（必要なら視覚非表示 `aria-live`） |
| 8 | `src/app/App.tsx:1011` | Toast「`${targets.length} 件をピン止めしました`」 | 同上（#5 の複数件版） | Toast を廃止し、行の変化のみで伝える |
| 9 | `src/app/App.tsx:1017` | Toast「`${targets.length} 件のピン止めを外しました`」 | 同上（#6 の複数件版） | Toast を廃止し、行の変化のみで伝える |
| 10 | `src/app/App.tsx:1027` | Toast「パスをコピーしました」 | 同上（#1 の複数件版） | #1 と同じ方式へ統一 |
| 11 | `src/app/App.tsx:1060` | Toast「パスをコピーしました」 | 同上（Recent 版） | #1 と同じ方式へ統一 |
| 12 | `src/app/App.tsx:1191` | Toast「`${label}をオン/オフにしました`」 | `知らせるだけ` の表示モード切替に Toast を使用 | Toast を廃止し、Status bar / Top bar 端の極小点または微細な明度遷移へ置き換えを検討（Read モード時・タイプライター切替時の視認性は要確認） |
| 13 | `src/app/App.tsx:1219` | Toast「`{文字数} 文字 · 読了目安 {時間}`」（IDEA-003 / AC-C-27） | `知らせるだけ` の補助情報表示に Toast を使用 | Status bar の文字数表示を一時的に「文字数 · 読了目安」へ差し替えて明度遷移させる案と、コマンドパレット明示照会としての例外許容案を比較検討（下記 §2.3 参照） |
| 14 | `src/app/App.tsx:1372` | Toast「コピーを保存しました」 | 保存ダイアログ完了後の報告のみでアクションなし | Toast を廃止し、バナー内ボタンの一時的な明度・Check 変化等で静かに返すか、別名保存の安心感を重視して最小限のローカル FB へ移す |

#### (B) あわせて見直すべき点（過小通知・a11y 補強候補 — 別 PR で検討）

本棚卸しで、`知らせるだけ` の過剰通知とは逆方向の課題も確認された。これらも本 PR では変更せず、別 PR の検討対象として記録する。

- **`データが失われそう` なのにバナー裏付けのない 3 秒 Toast（3 箇所）**:
  - `src/app/App.tsx:255`（復元用スナップショットの更新失敗 `RECOVERY_WARNING`）
  - `src/app/App.tsx:494`（外部変更の読み込み失敗）
  - `src/features/shell/use-document-close.tsx:113`（終了時の保存確認リスナー登録失敗）
  - 残り 2 箇所（`App.tsx:1360`、`use-document-close.tsx:100`）は元の `ProblemBanner` が画面に残るためデータ保護の前提は保たれているが、上記 3 箇所は 3 秒で消えると利用者が気づかない恐れがある。
- **インラインエラーへの `role="alert"` 未付与（2 箇所）**:
  - `src/app/App.tsx:1544`（`.title-error`）、`src/features/frontmatter/Metadata.tsx:110,170`（`.metadata-error`）は視覚的には明示されているが、支援技術向けの `role="alert"` が未設定。

### 2.3 アクセシビリティと静かさのバランス

`principles.md` §9（「静かな UI は薄くて見えない UI ではない」「色だけで重大状態を伝えない」「`prefers-reduced-motion` を尊重」）および `AGENTS.md` §5（「保存失敗・競合・データ消失リスクは静かにしすぎない」）と本ルールを両立させるため、次を守る。

1. **色・明度だけの表現は `知らせるだけ` に限定する**:
   - `データが失われそう`・`利用者の操作が必要` では必ずアイコン・テキスト・操作導線を伴わせ、色覚特性や低視力でも状態を取りこぼさない。
2. **テキストの明度遷移でコントラスト 4.5:1 を割らない**:
   - ADR-034（フォーカスモード）と同じく、文字に `opacity` を掛けてコントラストを下げる方法は採らない。
   - 遷移の始点・終点ともに `palettes.css` の定義済みトークン（例: `--text-subtle` ↔ `--text-primary`）を使うことで、全 8 配色 × Light / Dark で背景とのコントラスト 4.5:1 以上を保つ（`palettes.test.ts` の既存検査と整合）。
3. **スクリーンリーダーへの伝達を失わない**:
   - 視覚上 Toast を廃止した操作（パスコピー、表示モード切替、読了時間など）でも、視覚的ノイズを増やさない単一の視覚非表示ライブリージョン（`.sr-only` + `role="status"` + `aria-live="polite"`）へ短文を流す設計を推奨する。これにより「目には静か、支援技術には明確」を両立できる。
4. **`prefers-reduced-motion` の尊重**:
   - `src/ui/tokens/tokens.css` 既存の `@media (prefers-reduced-motion: reduce)`（`--duration-*` を `1ms` 化）をすべての色・明度遷移にも適用する。
5. **判断が分かれ得る緊張点（承認時の確認ポイント）**:
   - **読了時間（`App.tsx:1219` / IDEA-003 / AC-C-27）**: Status bar へ寄せると集中表示（`zenMode`）中は Status bar 自体が非表示になるため結果が見えない。`zenMode` 時のみ TopBar 側へ出すか、あるいは「利用者がコマンドパレットから明示的に照会した数値の回答」として Toast を例外許容するかは実装前に確定させる必要がある。
   - **フォーカス系トグル（`App.tsx:1191` / ADR-034）**: Read モード中に F8 / F9 を押した場合やタイプライターモード切替時は、即座に本文の見た目が変わらない。静かなトーン変化（Status bar / TopBar の極小点等）で操作の成否が十分に伝わるか確認が必要。
   - **アクション付き Toast の線引き**: Archive Undo（`App.tsx:958, 996`）と復元破棄 Undo（`App.tsx:1400`）は `principles.md` §8（Confirm Modal を避けるための Undo 導線）により `利用者の操作が必要` とした。PDF 書き出し完了 Toast（`App.tsx:1164`、`開く` / `フォルダを開く` 付き）も同じ区分で残すか、完了通知として縮小するかは確認が要る。

---

## 3. 決定論的なガード案（設計のみ・未実装）

`AGENTS.md` §9 に従い、人の注意やレビューだけに頼らず、同じ種類の違反（`知らせるだけ` の Toast 追加や無断の通知 UI 新設）を機械的・決定論的に止める。
**新しいスクリプトや workflow は増やさず、既存の `G-004`（TypeScript 型チェック）と `G-003`（`scripts/check-drift.mjs` の AST 解析）を拡張する。**

### 3.1 第 1 層: 型による緊急度区分の強制（既存 `G-004` の拡張）

Toast を呼び出す関数の引数に緊急度区分を型で必須化する。

```ts
// 設計案（実装は別 PR）
export type ToastUrgency = "action_required" | "data_risk_supplement";
// "info_only"（知らせるだけ）は型として存在させず、Toast へ渡せないようにする。
export interface ToastRequest {
  urgency: ToastUrgency;
  message: string;
  actions?: BannerAction[];
}
```

- `showToast("...")` のような文字列 1 引数の安易な呼び出しを型エラーにする。
- `data_risk` 単独の Toast は型で許さず、バナー併用時の補助通知（`data_risk_supplement`）のみに絞る。

### 3.2 第 2 層: AST 静的検査による回帰防止（既存 `G-003` `scripts/check-drift.mjs` の拡張）

型だけでは「本来は `知らせるだけ` なのに `urgency: "action_required"` を付けて通す」抜け道が残る。
`scripts/check-drift.mjs` はすでに `vite` の `parseSync` による決定論的な AST 検査（テスト無効化検出）を持っているため、同じ仕組みで `src/`（`*.test.ts(x)` を除く）を走査し、次を検証する。

1. **禁止 API の検出**:
   - `window.alert` / `window.confirm` / `alert(...)` / `confirm(...)` の呼び出しを禁止する。
2. **Toast 呼び出しの静的検証**:
   - `showToast(...)` の呼び出しを AST で抽出し、`urgency` がオブジェクトリテラル上の静的文字列であることを要求する（動的変数・スプレッドで隠す形をエラーにする）。
   - `urgency: "action_required"` で `actions` が空の呼び出しが `catch` 節・エラーハンドラ・前提ガード以外の通常完了経路に置かれていないか検査する。
   - **移行期の許可台帳（縮小専用）**: `scripts/test-exceptions.json` と同じ構造で `scripts/notification-exceptions.json`（`{ file, message, why }`）を持ち、段階移行中の既存違反 14 件だけを登録する。新規の未登録 Toast は即座に CI で落とし、是正済みで不要になった例外が残っている場合もエラーにする（`check-drift.mjs` の `usedExceptions` と同じ仕組みで確実に 0 件へ収束させる）。
3. **別製通知 UI の無断新設の検出**:
   - `role="alert"` / `role="status"` / `aria-live` / `<dialog>` を持つ JSX 要素を AST で抽出し、許可された通知基盤・受動表示コンポーネント一覧（`Banner.tsx`、`use-document-close.tsx`、`SettingsModal.tsx`、`TableDialog.tsx`、`FindBar.tsx`、`SearchAllPanel.tsx`、および将来導入する `.sr-only` ライブリージョン）以外のファイルへの無断追加を検出する。
   - 新たに通知面を増やす場合は、ADR または許可一覧の明示更新を必要にし、PR の差分に必ず現れるようにする。

### 3.3 誤検知の回避と回帰テスト

- **誤検知の回避**:
  - 正規表現ではなく `parseSync` による AST 走査を使うため、コメントや一般文字列リテラル内の `"showToast"` や `"role=\"alert\""` を誤検知しない。
  - テストファイル（`*.test.ts(x)`）と `e2e/` は対象外とする。
  - `FindBar.tsx`・`SearchAllPanel.tsx`・`SettingsModal.tsx` などの既存の受動インライン表示は許可一覧で構造的に区別する。
- **ガード自体の回帰テスト**:
  - 実装 PR 時に、既存の `scripts/check-drift.test.mjs`（`G-040`）へ以下を確かめる単体テストを追加する:
    - 無印または動的 `urgency` の `showToast` を検出すること
    - `window.alert` / `window.confirm` の混入を検出すること
    - 未許可ファイルでの `role="status"` / `role="alert"` 新設を検出すること
    - 使われなくなった移行例外の残存を検出すること
  - 実装 PR 時に `.specs/quality/guards.md` へ登録（または `G-003` の拡張として追記）する。

---

## 影響・今後の進め方

- **本 PR（ADR-036 提案）**: `.specs/decisions/036-quiet-status-notifications.md` の追加のみ。アプリコード・既存仕様本文・`check-drift.mjs` は変更しない。
- **承認後の後続 PR（予定）**:
  1. 本 ADR の Status を `Accepted` へ更新し、`ui/design-system.md`・`ui/interactions.md`・`quality/acceptance-criteria.md`（必要に応じて `AC-C-27` 等）へルールを反映する。
  2. §2.2 (A) の違反 14 件を段階的に静かな表現へ置き換え、必要なら `.sr-only` ライブリージョンと §2.2 (B) の過小通知・`role="alert"` 見直しを実施する。
  3. §3 の型制約と `check-drift.mjs` 拡張・回帰テスト・ガード台帳登録を実装する。
