| AUTO-044 | PDF の既定ファイル名を `<タイトル>.pdf` とし、完了 Toast の操作を「フォルダを開く」とする（ファイル選択状態で開く Reveal は Workspace scope の判定に掛かるため使用しない） | Low |
# 実装中に AI が独断で決めたこと

> 仕様書（`.specs/`）に書かれていなかった判断の記録。
> 判断の理由・経緯は [`.specs/history/auto-decisions-log.md`](.specs/history/auto-decisions-log.md) に当時のまま残してある。
> ここは**要確認のものと一覧**だけを置く。新しく独断したら、下の表に1行足す。

## 要確認（未解決）

### AUTO-004 名前と識別子 — **High**

`quiet-md`（npm / crate）、`com.quiet-md.app`（Tauri identifier）、`Quiet`（productName / Window title）。
リポジトリ名から機械的に決めた。**identifier は配布後に変えるとアップデート経路が切れる**ので、リリース前に確定してほしい。

### AUTO-011 Editor は本文だけを扱う — **High**

CodeMirror へ渡すのは Front Matter を除いた本文。Front Matter は Metadata UI が持ち、保存時に結合する。
副作用として **Editor の `Ctrl+F` は Front Matter を検索しない**。Metadata の Raw で編集する必要がある。

### AUTO-017 ESLint を入れていない — Medium

`npm run check` は TypeScript strict + vitest のみ。**入れるなら早い方が良い**（あとからだと既存コード全体に警告が出る）。

### ADR-017 CJK の改行を詰める設定を作っていない — Medium

段落内の改行が CJK 同士に挟まれているとき、Preview では空白を残さずに詰める（ADR-017）。
ファイルは変えないが、**同じ文書を GitHub 等で開くと従来どおり空白が入る**ため、
表示が Quiet だけ違う。off にする設定を持つかどうかは決めていない。
他ツールへ貼る場面が出たら判断してほしい。

### AUTO-018 UI 文言を日本語にした — **High**

「新規ノート」「設定」など本文は日本語。ただし画面の骨格に当たる短い語（`Notes` / `Archive` / `Write` / `Split` / `Read` /
`Metadata` / `Fields` / `Raw` / `Settings` / `Done`）はプロトタイプの見た目を保つため英語のまま。どちらにも寄せられる。

## 一覧

| ID | 判断 | 重要度 |
|---|---|---|
| AUTO-001 | アプリをリポジトリのルート直下に置く | Low |
| AUTO-002 | Vite + React 19 + TypeScript を手書きで scaffold | Low |
| AUTO-003 | 状態管理ライブラリを入れず React 標準で始める | Medium |
| AUTO-004 | パッケージ名・アプリ識別子を `quiet-md` / `com.quiet-md.app` に | **High** |
| AUTO-005 | `workspace-service` を追加（architecture のモジュール一覧にない） | Low |
| AUTO-006 | Tauri の外で動かすためのフォールバックを用意した | Medium |
| AUTO-007 | ignore 対象に `target` `dist` `build` を追加 | Medium |
| AUTO-008 | Workspace 走査の上限を 20,000 ファイル / 深さ 16 に | Medium |
| AUTO-009 | content hash に blake3 を採用 | Low |
| AUTO-010 | crash recovery の snapshot 間隔を 4 秒に | Low |
| AUTO-011 | Editor は本文だけを扱い、Front Matter は Metadata UI が持つ | **High** |
| AUTO-012 | 文字数の定義を「空白と改行を除いた文字数」に | Low |
| AUTO-013 | Duplicate のファイル名を `name copy.md` に | Low |
| AUTO-014 | Undo 付き Toast は Archive だけに使う | Low |
| AUTO-015 | Quick Open と Command Palette を 1 つの入口に統合 | Medium |
| AUTO-016 | 見出し id の prefix を sanitize の既定のままにした | Low |
| AUTO-017 | ESLint を入れていない | Medium |
| AUTO-018 | UI 文言を日本語にした | **High** |
| AUTO-019 | Window の初期サイズを 1200×820 に | Low |
| AUTO-020 | Windows インストーラを NSIS / ユーザー単位に | Medium |
| AUTO-021 | Rename 失敗時は元の名前へ戻し、inline error を出す | Low |
| AUTO-022 | 箇条書きで番号付きリストの番号を進め、task list は未チェックで継ぐ | Low |
| AUTO-023 | リストの depth をインデント幅ではなく実際の構造から数える | Medium |
| AUTO-024 | 範囲選択中と IME 変換中はリスト編集に介入しない | Medium |
| AUTO-025 | コードの色は5役に固定し、割り当てのない token は本文色のまま残す | Medium |
| AUTO-026 | `rehype-highlight` の `common`（約37言語）をそのまま同梱する | Medium |
| AUTO-027 | Window controls の Close だけ hover 色を変える | Low |
| AUTO-028 | Search All の下限を2文字、debounce を 220ms に | Low |
| AUTO-029 | Search All の結果から Read モードで飛ぶと Split へ切り替える | Medium |
| AUTO-030 | 同期スクロールの基準を画面上端ではなく 72px 下に | Low |
| AUTO-031 | `searchKeymap` を丸ごと入れるのをやめた（既存不具合の修正） | Medium |
| AUTO-032 | `Ctrl+O` を「ファイルを開く」に割り当てた | Low |
| AUTO-033 | Recent の表示件数の選択肢を 3 / 5 / 8 / 12 / 20 / 30、既定 8 にした | Low |
| AUTO-034 | Workspace を指定して起動したときは「前回のノート」を開かない | Medium |
| AUTO-035 | `useTruncationTooltip` に `always` オプションを足した | Low |
| AUTO-036 | ブラウザのフォールバックに Workspace 外のサンプルと初期 Recent を入れた | Low |
| AUTO-037 | ``` を打つと閉じの ``` を補完する（介入条件は履歴側に記載） | Medium |
| AUTO-038 | リリースは手動起動の GitHub Actions で行い、バージョンは 5 ファイル一括で上げる | Medium |
| AUTO-039 | React の入力欄でも IME 変換中は Enter / Escape を横取りしない（AUTO-024 の適用先を広げた） | Medium |
| AUTO-040 | 全角で打たれた Markdown 記号を、入力時と変換確定後の 2 経路で半角へ直す | Medium |
| AUTO-041 | `--font-mono` の末尾に日本語等幅フォントを足した | Low |
| AUTO-042 | 新規ノート作成と Rename の直後はタイトル欄へフォーカスし、全文を選択した状態にする（打ち始めれば `Untitled` が置き換わる） | Low |
| AUTO-043 | ピン止めは Notes と Archive の両方で有効であり、Recent には表示しない。Archive と同様に相対パスで保持し、Rename 時は新しい相対パスへ追従する。 | Low |
| AUTO-046 | Preview のタスクリストのチェックボックスをクリックして `[ ]` ↔ `[x]` を切り替える（Preview で編集可能な操作はこれのみ）。書き換えはエディタの view へ dispatch し、変更される 1 文字のみを差し替える（行全体を差し替えると、その行のカーソルが行頭へ移動するため）。行の対応は `data-source-line` とは別に `data-task-line` で保持し、scroll 同期の対応表には含めない。 | Medium |
| AUTO-045 | ノートごとのカーソル位置を Recent と同様に App settings で保持（Workspace 外ファイルにも適用、ユーザーフォルダへは書き込まない）。上限 200 件（古い順に破棄）、行と桁で保持し復元時に文書範囲へ丸める。設定項目としては非公開 | Low |
| AUTO-049 | Preview のコードブロックに、ホバー時のみ表示するコピーボタンを設置する。`pre` は横スクロールするため、ボタンは `pre` を包む `div.code-block` 側に配置して右上に固定する。コピーする文字列は末尾の改行を 1 つ削除する。押下後はアイコンを 1.5 秒間 Check に変更し、Toast は表示しない。紙面（PDF）および書き出し HTML には含めない。 | Low |
| AUTO-048 | Window へのドロップ時は、最後に focus した Window ではなくドロップ先の Window で開き、新規 Window は作成しない（ADR-018）。複数ドロップされた場合は、最初に分類できた 1 つのみを処理する。Markdown でもフォルダでもない場合は Toast で通知する。フォルダは `desktop-ux.md` §3（DRAFT）の確認を挟まず、CLI 引数と同様に Workspace として開く。 | Medium |
| AUTO-047 | テキスト選択中に URL を貼り付けた際、`[選択文字](URL)` に変換する。単一行・非空の 1 選択に 1 本の http(s) URL を貼り付けた場合のみ適用し、選択なし・複数行・複数カーソル・URL 以外・IME 変換中は標準の貼り付けを行う。選択文字の `[` `]` はエスケープし、括弧を含む URL は `<...>` で囲む。 | Low |
| AUTO-050 | クリップボードの画像を貼り付けた際、画像を保存し、ノートからの相対パスで `![](...)` を挿入する。保存先は、Workspace 内のノートなら `<root>/assets/`、Workspace 外の単体ファイルなら `<ノートのフォルダ>/assets/` とする。ファイル名は `image-YYYYMMDD-HHMMSS.<ext>`（ローカル時刻。タイトルは含めない。png / jpg / gif / webp のみ）とし、同名ファイルが存在する場合は Rust 側で `-2`、`-3` … を付与する。画像のバイト列は base64 で IPC 経由で渡す。`assets/` は `.md` のみを対象とするサイドバーには表示しない。 | Medium |
| AUTO-052 | サイドバーのピン止めアイコンには `--accent` を適用する。design-system の Accent 限定リストにはないが、Workspace 一覧の現在地アイコン（ADR-016）と同じ非文字の小要素であるため、`--accent-text` は使用しない。 | Low |
| AUTO-053 | IME 確定時の半角化は、その composition で確定した範囲 `[compositionFrom, head)` に限定する。開始位置は ViewPlugin が `compositionstart` で記録し、変換中の変更に沿って移動させる。行頭の Markdown 記号（AUTO-040）の判定を先に行い、そちらで修正された場合は半角化を実行しない。直接入力（inputHandler）も同じ表で変換する。 | Medium |
| AUTO-054 | 本文の右クリックメニュー（ADR-025）のうち、ADR に記載のない箇所の扱い。ブロック書式は、対象行に接頭辞を持つ行と持たない行が混在する場合、持たない行にのみ付与する。行頭で終わる選択範囲は、その行を対象に含めない。「"◯◯" を検索」の表示は、空白を 1 つに畳んだうえで 20 文字で省略する。切り取りとコピーがクリップボードへ書き込めなかった場合も、貼り付けと同様に Toast で通知する。 | Low |
| AUTO-055 | 一括操作の対象は、その操作で実際に状態が変わる行のみとする。アーカイブ済みと未アーカイブが混在した選択で「アーカイブ」を実行した場合、対象は未アーカイブの行のみとし、Toast の件数と「元に戻す」の対象もその一覧とする。ピン止めおよびその解除も同様とする。 | Low |
| AUTO-056 | E2E は Playwright で 2 層にする。(1) `e2e/`: vite dev server（メモリ IO）に Chromium を当て、UI の流れを見る。(2) `e2e-native/`: デバッグ版の Quiet を起動し、WebView2 の DevTools Protocol（`tauri.e2e.conf.json` の `additionalBrowserArgs` で `--remote-debugging-port` を渡す）へ Playwright をつないで実ファイル IO を見る。WebdriverIO + tauri-driver は、msedgedriver を WebView2 の版に合わせる手間と依存（Rust 製 driver の追加ビルド）が増える割に得るものが同じなので使わない。実アプリ版は identifier を `com.quiet-md.e2e` に差し替えてビルドし（`src-tauri/tauri.e2e.conf.json`）、普段使いの Quiet の設定・single instance とぶつけない。テスト名は `AC-<節>-<番号>` で始める（`acceptance-criteria.md` 冒頭） | Low |
| AUTO-057 | 目次の項目を押して Editor の見出しへ移ったら、本文へ focus を戻す。Popover が閉じると focus の行き先が無くなり、キーボードだけでは続けて書けなかったため（AC-F-6 / AC-M-1） | Low |
| AUTO-058 | ディスクから本文を読み直した回数（`loadId`）を Document state に持ち、Editor の key に含める。Editor は外から text を流し込まない（U-008）ため、外部変更の読み直し（AC-K-2）と conflict の「ディスクから再読込」を画面へ反映するには作り直すしかない。自分の編集・保存、開いている文書の開き直しでは増やさず、カーソルを保つ | Medium |
| AUTO-059 | 保存の完了前に追加入力があれば、切替・終了前にその版まで保存する。競合・外部削除・保存失敗時の扱いと自動保存オフの範囲は ADR-029 を参照。 | Medium |
| AUTO-060 | 目次は Write / Split では編集面、Read ではプレビューの上端から 72px（ADR-012）を基準に現在地を示す。冒頭は最初の見出し、スクロール可能な文書の末尾は最後の見出しを選ぶ。開いたときに現在地へフォーカスし、上下・Home・End で移動する。 | Low |
| AUTO-061 | Read で文書内検索を呼ぶと横断検索の移動と同じく Split を開く。編集欄で 1 行の文字列を選択して検索を開いたときはそれを初期値にし、検索欄を閉じたら本文に戻す。 | Low |
| AUTO-062 | Mist Live（ADR-030）は既存の表示モードと別に編集方式を記憶する。初回はサイドバーを畳む。Live の本文は編集フォントサイズに 4px 足し、表示範囲の前後約1万文字を装飾する。5万文字以上の単一ブロックや入れ子の表・コードは原文を維持する。 | Medium |
| AUTO-063 | テーブルの初期値は見出しを含む3列3行。本文を分断せず現在行の下か空行へ挿入する。GUI は4,000セルまでとし、変更した表だけを標準のパイプ区切りに整える。Alt + クリックで原文にも移れる（ADR-031）。 | Low |
| AUTO-064 | 設定の外観に実際の配色による8色の見本を並べ、明暗の選択とは独立して記憶する。既存設定と未知の配色は Mist に戻す。印刷は Mist の Light に固定する（ADR-032）。 | Low |
| AUTO-065 | ADR-029〜032 を #35 の遅延読み込みと #36 の `loadId` に合わせて統合した。ディスクからの読み直しは `loadId` を Editor の key に含めて作り直す方式に一本化し、Editor 内で原文を差し替える別経路（`reload`）は持たない。Live の装飾（`live-markdown`）・テーブル編集画面・目次（見出し抽出と現在地の追跡をまとめた `TocOutline`）は遅延読み込みにし、本文リンクの解決は描画系を含まない `note-path.ts` に置く。初期バンドルに remark / highlight.js を含めないため | Medium |
| AUTO-066 | 外部変更の読み直しでは `loadId` による Editor の作り直しを残し、破棄直前の本文・選択・フォーカス・`.editor-pane` の scrollTop を新しい Editor へ引き継ぐ（ADR-033）。引き継ぐのは同じ文書で `loadId` だけが変わったときに限り、開く・Rename・切替では従来どおり `cursorPositions` へ戻す。位置は前後の共通の先頭・末尾を除いた差分で写し、はみ出す位置は変わった範囲の終わり（短くなれば文末）へ丸める。ブラウザ版 E2E のため、フォールバックに外部変更の模擬（`simulateExternalChange`、開発サーバーでは `window.__quietFallback.externalChange`）と watcher の代わり（`onFileChange` がフォールバックを購読）を足した | Medium |
| AUTO-071 | 長文 Markdown 編集の入力遅延を抑えるため、Preview / TOC / 文字数集計に文書サイズに応じた適応デバウンス（15,000 文字未満は 0ms で即時維持、以降 150 / 300 / 450ms、統計は 150 / 250 / 350ms。文書切替・`loadId` 変化時は即時無効化）と、セクション単位の有界キャッシュ（グローバル LRU 512 件＋直前文書の作業集合キャッシュ上限 4,096 件・スキャン耐性、unified パイプライン凍結再利用、非衝突見出しの O(N) slug 判定）を導入する。リンク参照定義（引用・リスト内・エスケープ `\]`・複数行ラベル含む、正規表現バックトラッキングのない線形走査）・脚注・HTML ブロック・非列 0/コンテナ内フェンスがある文書は単一セクション描画へフォールバックする。Preview のタスク操作は `preventDefault` したうえで描画時と編集時の本文の版を照合し、古い描画からの操作は拒否して最新本文で再描画する。IME 変換中（`compositionstart`〜`compositionend`）は `Editor.onChange` と Mist Live の装飾再構築を保留しつつ、変更のたびに O(1) で `DocumentService.markPendingEdit` を通して dirty 保護（変換途中 blur/切替保存後の後続入力再登録・外部変更の自動再読込抑止・先行保存完了後の変換取消で clean 復元）を行い、次の `compositionstart` や確定時に必ず flush する。 | Medium |
| AUTO-073 | Native の Workspace root・許可した単体ファイル・watcher を Window ごとの `WindowState` に分け、IPC の呼び出し元 Window から解決する（引数で他の Window を指定させない）。外部変更は `emit_to` でその Workspace を開いた Window へだけ送り、Frontend も `getCurrentWindow().listen` で自分宛だけを購読する。自己保存の記録は同じフォルダを2窓で開けるためプロセス共有のまま。Window の破棄で状態と監視を解放する（監査 4、G-026）。ADR-018 の Context に書いた「Workspace root と watcher はプロセスごとに1つ」の制約はこれで解消する | Medium |
| AUTO-100 | 監査 5・6 の保存検査では自動保存オフの Ctrl+S、Windows の共有モードで置換を拒んだ終了取消と再試行、WebView2 の合成変換と先行入力の自動保存を実ファイルで照合する（G-050、G-051）。Microsoft IME の実キーと監査 9 の NSIS 上書き更新は test-strategy.md §5・§10 の手動確認に分ける。 | Low |

## 未実装リスト

MVP に含まれるが、まだ手を付けていないもの。

| 項目 | 仕様 | 状態 |
|---|---|---|
| Settings の Default location | `product/requirements.md` §3.7 | UI 未実装 |
| macOS 対応 | U-009 | 仕様通り後回し。Rust 側は分岐済み |

## 検証状況

最新の実行結果だけを置く。過去の回は git 履歴を見る。

- 2026-09-17: `npm run check` 240 passed（16 files）、`cargo test` 45 passed（AUTO-043 / ADR-020 のピン止めを含む）
- **未検証**: デスクトップでの起動（`npm run tauri:dev` 未実行）、関連付けからのダブルクリック起動、
  二重起動時の argv 受け渡し、macOS の `RunEvent::Opened`
- 2026-09-10: `npm run dev`（ブラウザ）で確認 — 全角記号の置き換え（`＃`＋空白 / `ー`＋全角空白 /
  `｀｀｀` / `｜`）、CJK の改行が詰まること、Command Palette の Enter が従来どおり動くこと。
  `BIZ UDGothic` / `MS Gothic` の実在も確認（ただし ASCII と CJK の字幅比は 1:1.82。
  1:2 にはならない — design-system.md §3 に記載）
- 2026-09-10: **IME 実機で確認**（Windows 11 / WebView2 / MS-IME、`npm run tauri:dev`）
  - AUTO-039: Command Palette で変換確定の Enter が実行にならず、確定後の Enter は実行される。
    タイトル欄でも変換確定の Enter で Rename が走らない
  - AUTO-040: **入力ハンドラだけでは足りず、修正が要った。**
    MS-IME はひらがなモードの空白キーで全角空白を composition として入れるため、
    `view.composing` が立って `inputHandler` が介入できない。`compositionend` 後の見直しを足し、
    `ー` + 空白キー → `- ` になることを確認
  - AUTO-041: `BIZ UDGothic` / `MS Gothic` の実在を確認
- 2026-09-10（2 回目）: AUTO-040 を「空白キーを待たない」形へ広げて再確認
  - `-` キー → Enter（変換確定）だけで `- ` になる
  - 半角 `-` + 全角空白 → `- ` になる（`#　` も同じ経路）
  - `keydown` の `preventDefault()` では IME を止められないことを実測（`- ` と `ー` が両方入る）
- **未検証**: 日本語入力での文字欠落（AC-C）。
  AUTO-039 の Escape 側（変換中の Escape で編集が破棄されないこと）は、
  自動操作から Escape をアプリへ届けられず再現できなかった。手で確認したい

### この端末で分かったこと（AUTO-040 の効き方）

MS-IME はひらがなモードでも `#` `>` を**半角のまま**出す。全角になるのは
`-` → `ー`、`.` → `。`、空白 → `　` など。そのため直す形は 2 通りある。

- 記号が全角（`ー` `＃` `１。`）→ 半角記号 + 半角空白へ
- 記号は半角だが**うしろの空白だけ全角**（`#　` `-　`）→ 半角空白へ

どちらも変換確定のあとに直す。**打った瞬間には直せない。**
`keydown` を `preventDefault()` しても Windows の IME はキーを受け取るため、
実機では `- ` と `ー` が両方入る（2026-09-10 に確認）。確定（Enter）を待つのが、
IME を壊さずにできる最短。記号が半角で出る `#` は Enter すら要らず、空白キーだけで直る。
| AUTO-067 | 再発防止の仕組みとして、ガード台帳（`.specs/quality/guards.md`）と AGENTS.md §9 / §10 を足し、台帳と実体（`scripts/`・workflow の job・台帳に書いた場所）のずれを `check-drift.mjs` で検出する。棚卸しの頻度は、毎月 1 日の定期棚卸し（リーダーのオートメーションがワーカーを起動）とリリース前の確認（オーナー承認）。 | Low |
| AUTO-068 | フォーカス・タイプライター・集中表示（ADR-034）の設計の細部: 調整役へ確認した 6 点（薄めない単位は `editingRanges`／薄め色は opacity ではなく `--text-subtle`／Split は編集ペインのみ・Read は対象外でスイッチは無効化しない／集中表示はトップバーを残し、Ctrl+B では解除してサイドバーを一覧まで開く／F8・F9・Ctrl+Shift+.／タイプライターはキーボード操作のときだけ寄せる）は ADR-034 に書いた。それ以外に独断したのは次のとおり。(1) 切り替えの結果は Toast で返す（F9 は見た目がすぐ変わらないため）。(2) コマンド名は既存の「サイドバーの表示切替」にそろえて「〜の切替」。(3) パレットの「サイドバーの表示切替」も Ctrl+B と同じ扱い（集中表示中なら解除して一覧まで開く）。(4) タイプライターの下の余白は `.editor-wrap` の 40vh に 10vh を足すだけにし、上には足さない。(5) 薄める装飾は見えている範囲（viewport）の行にだけ付ける。(6) 確定後の作り直し・中央寄せは次の描画フレーム（requestAnimationFrame）で 1 回。(7) フォーカス・タイプライターの拡張は Live と同じく on のときだけ動的 import する（初期バンドルに含めない。Entry JS の増分は約 2 kB）。(8) 未使用だった `.cm-searchMatch` 用の上書きは入れない（Find bar のヒットは選択範囲なので常に明るい単位に入る）。 | Low |
| AUTO-069 | Crash recovery の復元 UI（#46）。snapshot が残った文書を開くと本文を snapshot にして `recovered` 状態で見せ、Inline banner で「続ける / ファイルの内容に戻す」を選ばせる。選ぶまで autosave せず、離れるときは snapshot に書いて残す。未保存の本文を捨てる操作（復元を断る・競合の再読込・保存失敗時の破棄）は snapshot を消さず App Data の `recovery/discarded/` へ退避する（最新 50 件）。文言・タイミング・既定の選択は ADR-035。定期書き込み、退避、保存後の削除は順番に処理する。退避失敗時は文書を開いたままにし、改名先への書き込みに失敗したら旧名の snapshot を残して再試行する | Medium |
| AUTO-070 | TypeScript 7 の型検査を維持し、型情報を使う Lint は Oxlint と oxlint-tsgolint で実行する（G-021）。Promise は src・E2E・設定ファイルを検査し、React Hooks は Playwright の fixture 引数 use と区別するため src に適用する。リサイズ中に最大化状態を取得できなければ直前の表示を保ち、次の通知で更新する。CI は既存 2 ジョブに npm run lint と src-tauri での cargo clippy --locked --all-targets -- -D warnings（G-022）を追加する。 | Low |
| AUTO-072 | 競合時の「自分の変更を残す」は、競合を知らせた外部版だけに適用する（U-010 / U-028）。保存時の照合で先に競合を検出した場合も外部版を記録する。版が不明または選択時のハッシュと異なる場合は、原本を書き換えず現在の版で選択を求め直す。読込や退避の途中に来た通知は読み込んだ本文のハッシュと照合する。重複通知でも本文と異なれば競合を残す。保存失敗時は退避キューの実行時にも文書と保存の基準版を照合し、未解決の競合では最新の本文を即時に残す。破棄時は退避と終了・再読込の確定を同じキュー内で行い、後続の即時・定期書き込みが復元候補を再作成しないようにする。 既存の snapshot があり得るときは保存前に同じキューで確認し、内容が異なれば保存予定の本文へ先に更新する。更新に失敗したら原本を書き換えず再試行を待つ（AUTO-074 で改めた）。削除に失敗しても、次回は原本と一致するため旧版を復元しない。退避中に IME 入力があれば終了・再読込を確定しない。 | Medium |
| AUTO-074 | 保存前に旧 recovery snapshot を更新できなくても原本への保存は続け、Toast「復元用の控えを更新できませんでした。ファイルへの保存は続けます」で知らせる（recovery は補助機能。G-025）。保存後の削除は通常どおり試み、次の保存でも snapshot を確かめる。削除まで失敗して旧版が残った場合は、次に開いたとき復元の確認（ADR-035）に出るだけで原本は書き換えない。退避の直後に追記・IME 入力が見つかって終了・再読込を中止したら、その場で最新の本文を snapshot に書く。「ファイルの内容に戻す」の退避中に来た終了要求は捨てず、退避の完了後に新しい状態で終了を続ける（G-020） | Medium |
| AUTO-090 | 監査 7・8。G-003 は Vite でテスト呼び出し（options・文脈の skip、条件つきの登録を含む）、YAML で必須ジョブの run・実行条件・順序・shell を調べ、必須の npm script とテスト設定を固定し、正当な例外は scripts/test-exceptions.json に意図つきで書く。package-lock.json の最上位と packages[""] を照合する。入力を差し替える回帰テストを npm run check に含める（G-040）。Release は既存の Windows ジョブで、同版指定を含め版確定後に PR 相当の検査を直列実行する（G-011）。実アプリのビルドも含むため上限は 150 分とする。 | Low |
| AUTO-091 | 製品と技術の底上げ・育成（AGENTS.md §14 / §15）の決定論的な検査は、新しいスクリプトを作らず check-drift の組織の台帳のブロック（G-024）を広げて入れる。育成の段階は L1（手順書どおりの小さな変更）〜L4（リーダー級）の 4 段で、直近 5 件の初回受け入れ率が 80% 以上なら 1 段上げ、2 件続けて差し戻しならまず手順書を直す。初回受け入れ率は「最初のレビューでマージを止める指摘が 0 件」の PR の割合で、初回記入の段階は測定前の仮置き。アイデア台帳は `.specs/ideas/`、育成台帳は `.specs/org/growth.md`、技術ナレッジと手順書は仕様ではないので `docs/knowledge/`・`docs/playbooks/` に置く | Low |
| AUTO-092 | 「文字数と読了時間」（AC-C-27）はコマンドパレットからのみ実行し、常設 UI を増やさず既存の Toast（3 秒自動消去）で表示する。文字数は StatusBar と同じ `countCharacters`（空白・改行除外、Front Matter 除外）を使い、コードブロックも本文として含める。読了時間は日本語 500 文字/分と英語 200 語/分を合算し、0 文字は「0 分」、非空で 1 分未満は「1 分未満」、1 分以上は四捨五入で「約 N 分」と表記する。Read モードでは非表示の Editor 選択を誤参照せず本文全体を対象にする。 | Low |
| AUTO-093 | CI・E2E の短縮（品質・検査対象・必須チェック名は変えない）。(1) `ci.yml#rust` は `CARGO_PROFILE_DEV_DEBUG=0`、`Swatinem/rust-cache@v2` の新キー、`~/.cargo/registry/index` のキャッシュ＋両方ヒット時の `CARGO_NET_OFFLINE=true`、`lld-link`（利用可能時）で、Clippy の毎回全依存再チェック・index 再取得・巨大 PDB 生成・MSVC リンク遅延を止める。(2) `e2e.yml#web` はメモリ IO のみのため `ubuntu-latest` へ移し、`~/.cache/ms-playwright` を `@playwright/test` の版でキャッシュした上で `playwright.config.ts` の CI `workers` を 4 にする。(3) `e2e.yml#native` は `actions/cache@v4` の `target/` 丸ごと保存を `Swatinem/rust-cache@v2` + `registry/index` キャッシュ + `CARGO_INCREMENTAL=0` + `CARGO_PROFILE_DEV_DEBUG=0` + `lld-link` に置き換え、`src-tauri/tauri.e2e.conf.json` で E2E 向けフロントビルドの sourcemap 出力を省き、`e2e-native/fixtures.ts` の CDP 接続・終了待ち poll 間隔を詰める。(4) `src-tauri/Cargo.toml` の `[lib] crate-type` はデスクトップ専用のため `["rlib"]` のみとし、未使用の `staticlib` / `cdylib` 生成を省く。 | Low |
| AUTO-110 | 実アプリの E2E（`e2e-native/`）は利用者の画面のフォーカスを奪わずに回す（オーナー要求、PR #82）。(1) `tauri.e2e.conf.json` の窓を `focus: false`（tao は `SW_SHOWNOACTIVATE` で表示する）と作業域の外の位置（x / y = -12000）で開き、新しい窓も main の `focus`・位置を引き継ぐ。隠れた窓で描画を止めないよう `--disable-features` に `CalculateNativeWinOcclusion` を足し、背景化の抑止フラグも渡す。(2) 窓の前面化は `src-tauri/src/window_focus.rs` の `bring_to_front` に集め、main の設定が `focus: false` のときは OS の前面化（`unminimize` / `set_focus`）をせず、前に出すはずだった窓のページに `window.__quietFocusRequests` の回数だけを残す。tao の `set_focus` は `SetForegroundWindow` を拒まれると Alt キーを `SendInput` で送って前面化の権限を奪うため、E2E 中に利用者の入力を乱す。本番の設定は `focus` を書かない（既定 true）ので従来どおり前面化する。(3) 入力は CDP でページへ送る。Playwright は接続したページに `Emulation.setFocusEmulationEnabled`（「focused で active なページを模す」）を掛けるので、窓が前面に無くても DOM の focus・キー入力・IME 合成（`Input.imeSetComposition`）は届く。同じ理由で `document.hasFocus()` はどの窓でも true になり、前面化の判定に使えないので前面化要求の回数で見る。`page.bringToFront()`（CDP の `Page.bringToFront`「タブを前に出して active にする」）は使わない。(4) 比べた案: Windows の別デスクトップ（`CreateDesktop`）は子プロセスを別デスクトップで起動するために Node の `spawn` では渡せない `STARTUPINFO.lpDesktop` が要り、専用の起動用ネイティブ補助が増える。Windows Sandbox は Windows Home では使えず（Microsoft Learn「Windows Sandbox is currently not supported on Windows Home edition」）、起動ごとに環境を作り直すので手元で手軽に回せない。最小化は WebView2 が描画を止めうるうえ、復元が前面化を伴う。(5) e2e-native に前面化・OS 入力・クリップボードの API を書かないこと、Rust の前面化が `window_focus.rs` だけにあること、e2e 設定の `focus: false` は check-drift が検査する（G-027）。CI（windows-latest）のジョブと必須チェックの名前は変えない | Low |
| AUTO-111 | #76。recovery snapshot に元にした版（`base: DiskRevision`）を持たせ、開いたときに原本が base と違えば、復元した本文の基準版を base にする（Ctrl+S は競合になり原本を上書きしない）。古い控えか、落ちている間の外部変更かは区別できないので、どちらも本文を見せて競合で選ばせる。`base` の無い v0.1.9 形式は、控えの savedAt より原本の更新時刻が新しければ古いものとして扱う（それ以外は従来どおり）。古い控えの競合は専用の文言にし、「自分の変更を残す」は今の版を discarded へ退避してから上書きする（退避できなければ上書きしない）。同じ版の通知では recovered を替えない。「元に戻す」も捨てる前の base を戻す。Rust の `clear_recovery` は NotFound 以外の削除失敗を返す（Frontend は保存を止めない）。ADR-035 追記 | Medium |
| AUTO-120 | 変更履歴の記録（ADR-037、PR #91）の細部。(1) 「上書きの前」は保存 command（`save_checked`）の中で、Quiet がこのプロセスで最後に書いた内容の hash（`SelfWrites::last_written`）と比べて決める。記録が無ければ `open`、あって違えば `external`。照合済みの版がその hash と同じなら（autosave の大半）ディスクを読み直さない。(2) 「離れるとき」は Frontend を変えず Rust で拾う。Frontend は開いている文書が変わるたびに `register_document_window` を呼び、Window を閉じる・終了すると `forget_window` が呼ばれるので、`AppState::set_window_document` で前の文書から離れたときに残す。Rename は `rename_document` の中で rename の前に残し、後で鍵を付け替える。Archive は論理的でファイルを動かさない（U-005）ので鍵は変わらず、`set_archived` で Archive する前に残すだけ。離れるときに残すのはディスクの内容が Quiet の最後に書いた内容と同じときだけ（外の変更は次の上書きの前に `external` として残る）。(3) 「最後の版から 30 日」は文書ごとの最新の版を基準にし、起動後の全体の掃除でだけ当てる。最新の版が今より先の時刻なら今から測る。版を書いたあと・付け替えたあとの文書ごとの掃除は、間引きと件数の上限だけを当てる（時計が 30 日より先へ進んだまま保存した 1 回で、その版が最新になって過去の版がすべて消えないように）。持ち主のいない（path.json のパスが無い）履歴は、最新の版が今から 30 日より古ければ起動後の掃除で消す（ADR-037 §2「§3 の期限で消える」）。(4) 1 日 1 版の日の区切りは UTC（std だけでは地方時のオフセットが取れず、依存を増やさない）。(5) 全体 200 MB は起動後の掃除に加え、版を書くたびにも当てる（1 セッションで超えないように）。版を書いたあとの文書ごとの掃除と全体の上限は、保存の command の外（専用の thread。続けて届いた依頼は 1 回にまとめる）で行い、保存を待たせない。版を書くことだけは上書きより前に済んでいる必要があるので command の中で行う。消せなかった版（ほかのプロセスが開いている等）は数から引かずに次に古い版へ進み、最後に残した版とそれより新しい版は消さない（古い依頼が、後から残された別の文書の版を消さないため。文書ごとの掃除では、まとめた依頼で残した版をどれも消さない）。版の無くなった鍵のディレクトリはそこでは消さず、その文書の次の掃除か起動後の掃除で消す。(6) 版の重複判定は最新の版とだけ、バイト列で比べる。`external` と `restore` は重複でも残す（ADR-037 §1 の 1・4、PR #98）。版が 1 つも無い文書は最初の保存で `save` を残す。時計が戻ったとき（今が最新の版以前）は、版の時刻を最新の版の直後（+1 ms）にして文書の中の順序を保つ（新しい `external` / `restore` が「最後の版から 30 日」などの掃除で消えないように）。そのときの `save` の間隔はこのプロセスの単調時計で測り、まだ測れなければ残す。残した版はその文書の掃除で消さない。(7) Rename 先の鍵に履歴が既にあれば版を 1 つずつ移してまとめる。移したあとで path.json を書き直せなければ、移したもの（ディレクトリごと・1 版ずつ）を旧い鍵へ戻す。(8) 失敗はログ（本文は出さない）と、プロセス内の文書ごとの最後の失敗時刻（`History::last_failure`）に残す。一覧の先頭に出すのは PR6。(9) 掃除で触るのは `history/` の下の鍵の名前（blake3 の 16 進 64 桁）の本物のディレクトリだけで、利用者のフォルダ・ジャンクション・シンボリックリンクはたどらない。鍵のディレクトリでも path.json 以外のものが残っていれば path.json を消さない。(10) 保存 command は、上書きの前の版を読んで履歴に書いたら、書く直前に照合し直す（その間に届いた外部の版を上書きしない。U-028） | Low |
| AUTO-130 | 競合時の差分（ADR-038 §2）は `@codemirror/merge` を使わず、`src/domain/document/conflict-diff.ts` に自前の差分を置く（PR #90）。行単位の Myers（共通の先頭・末尾を外してから、編集 `MAX_LINE_EDITS` = 1000 で打ち切り）でかたまりを作り、かたまりの中は `Intl.Segmenter` の書記素単位の Myers（片側 2 万書記素・編集 500・文書全体 20 万書記素まで。予算は文字単位を出せなかったかたまりで区切った分も差し引き、上限を超えたらその場で区切るのをやめる。長さが上限の 2 倍を超えるかたまりと片側が空のかたまりは書記素に分けない。PR #93 で直した性能指摘）で違う文字を示す。打ち切った範囲は 1 つのかたまりにまとめ `precise: false` とする（AC-T-13 の粗い差分）。比べる前に BOM を外し CRLF を LF にそろえ（Rust の read と同じ。単独の CR は残す）、結果は LF・BOM なしで返す。理由: `Chunk.build` は 5 MB で `scanLimit: 500`（MergeView の既定）だと 3.2 万文字を超える範囲を 1 つの変更にまとめて文書全体が 1 かたまりになり、しかも `precise` が true のまま。`timeout` だけでは 120 秒たっても終わらなかった。`unifiedMergeView` は承認・却下で文書を書き換える作りで、ADR-038 の読み取り専用・かたまりごとの選択と合わない。自前なら依存も初期バンドルも増えず、打ち切りを時刻でなく編集の数で決めるので結果が決定論的になる。比べた数字は `docs/knowledge/conflict-diff-engine.md` | Low |
| AUTO-131 | 差分の色は ADR-038 の `--diff-mine-bg` / `--diff-theirs-bg` に、行の中で違う文字の背景 `--diff-mine-mark` / `--diff-theirs-mark` を足した 4 色とし、全配色で共有する（`tokens.css`。コードの色・成功・エラーと同じ扱い）。自分は低彩度の青、外部は低彩度の琥珀で、Accent は使わない。全配色・明暗で `--text-primary`〜`--text-subtle` が 4.5:1 以上で、RGB の最大と最小の差が 48 以下（`palettes.test.ts`、AC-R-7）。Light の文字の強調は背景との差が小さいので、比べる画面（PR3）では色に頼らない印（下線など）と組み合わせる | Low |
| AUTO-132 | 比べる画面（ADR-038 §2 / ADR-037 §4、PR #93）は `.workspace` のグリッドの同じ升目に重ねる不透明な層とし、下の Editor / Preview の pane は外さず、隠さず `inert` にするだけにする。`visibility: hidden` で隠すと CodeMirror の IntersectionObserver が測り直してスクロール位置を動かし、Split では同期スクロールが Preview まで動かした（AC-R-5）。閉じるとき、フォーカスは次のフレームで開く前の要素へ返し、各 pane のスクロール位置を書き戻す（すぐ開き直された・React の StrictMode の付け直しのときは返さない）。表示は読み取り専用の CodeMirror（`editable: false`）で、5 MB でも描く行だけを DOM にする。違う行は自分を `−`、比べる版を `+` と行の背景で示し、比べる版の行の末尾に `theirsLabel`（「外部」など）の小さなラベルを付ける（擬似要素なのでコピーには入らない）。行の中の違う文字は背景に加えて下線（AUTO-131）。違いの無い範囲の折りたたみは前後 3 行を残し、畳める行が 2 行未満なら畳まない。畳んだ所は「同じ内容の N 行」のボタンで開く。差分の計算と 1 列の本文の組み立ては module Worker で行い、Worker が使えないときは 1 フレーム描いてから UI thread で行う。出入りの動きは `transform` だけの `--duration-flyout`（reduced motion では止める）。入口はまだ無く、開発サーバーでだけ `window.__quietCompare` から開ける（本番のビルドでは消える）。App の Entry に置くのは `lazy()` の 1 か所と状態 1 つ（Entry 109.99 kB / 上限 110.00 kB） | Low |
| AUTO-112 | 外部変更の読み込み失敗バナーの「再読み込み」は `reloadFromDisk` を直接呼ばず、`documentService.retryExternalChange(path)` でディスクの現在の版を外部変更の通知として扱い直す（clean なら読み直し、dirty なら競合バナーへ回して「自分の変更を残す / ディスクから再読込」を明示的に選ばせる。G-025）。G-003 の `action_required` ガードは if / else・三項の条件の「失敗の向き」で判定し、`showToast` の別名と `setToast` の直呼びを禁じる。インラインエラーの `role="alert"`（`.title-error`・`.metadata-error`、ADR-036 §2.2(B)）は、通知 UI の許可一覧へファイルごと足さず、check-drift の要素単位の許可一覧（ファイル＋静的 className）で許す（PR #92） | Medium |
| AUTO-080 | 期待版付き保存では、履歴用に読んだ内容が期待版と違えば即座に競合を返す。履歴用の読取りを省く場合も含め、履歴処理と一時ファイルの同期を終えてから rename 直前に原本のハッシュを照合する。作成・書込み・同期の失敗時も原本を照合し、競合の解決や退避の選択肢を保つため、外部編集の CONFLICT・削除の NOT_FOUND を優先する。最終読取りと rename は別操作なので、その間に書き換え・削除される競合は残る。一時ファイルは排他的に新規作成し、失敗時は自分で作った分だけ削除を試みる（G-030）。 | Medium |
| AUTO-081 | Watcher は自己保存と一致する連続通知を抑制し、同じパスで別のハッシュを観測したら次の自己保存まで通知の抑制だけを解除する。履歴が外部版を初回の版と誤認しないよう、最後に保存したハッシュは残す（AUTO-120）。監視が止まっているあいだの外部変更は watcher に届かないため、`read_document` と `document_revision` が返す版でも同じ解除をし、読み始めに抑制していた内容と違うものを読んだら読み直す（読んでから解除するまでに元へ戻った通知は捨てられているため。抑制は窓をまたいで共有し、別の窓の watcher が先に解除することもある）。Rename では移動先の古い記録も消す（#78）。中間の変更をどの経路でも観測できなかった場合は区別できない（G-031）。 | Low |
| AUTO-113 | 外部変更の再読み込みでは、押したときの警告と現在の警告の参照が一致するときだけ、成功時に警告を消し、失敗時に詳細を更新する。失敗ごとに新しいオブジェクトが作られるので、パスや文言が同じでも後から出た警告を区別できる（PR #97、G-025） | Low |
| AUTO-133 | 起動時の Entry JS（G-010）を軽くする遅延読み込み（PR #95）。(1) データ消失リスクの通知と操作（ProblemBanner・problemActions・終了時の CloseDialog）は遅延させない。(2) 入力欄やフォーカスを持つ遅延画面は `preloadable` で起動後の手すき時に先読みし、初めて開いたときも同じ描画で入力欄を出す（IME を含め、開いた直後の入力を本文へ漏らさない）。(3) G-010 の Entry JS は entry script に vendor 以外の modulepreload を足して測る（Rolldown が共有モジュールを別チャンクへ出しても数字だけが下がらないように）。(4) direct_response_exception の 2 箇所は PrintSheet.tsx の notifyPdfDone と AppCommandPalette.tsx の showReadingTime へ移し、G-003 の許可一覧も合わせた。規則は docs/knowledge/lazy-loading-entry-budget.md |
| AUTO-134 | 古い控えの競合解消（PR #96、ADR-039）。退避した外部版を照合に使えるのは、選択したセッションに対してキューに入れた保存 1 回だけとする。Rust は照合した UTF-8 の内容を BOM・改行ごと退避し、同じプロセスの別窓と採番・掃除が重ならないよう直列化する。時計が戻っても書いた直後のファイルはその回の掃除から外す | Low |
| AUTO-135 | 実アプリ E2E の再起動中断（#110）。起動完了を待つ間にもテストは中断するため、終了処理には spawn 直後から新しい子プロセスを渡す。終了処理と起動失敗時の掃除が重ならないよう、先に始まった側に任せる（G-028）。 | Low |
| AUTO-136 | 競合の解消で外部の版を履歴に残す（v0.3.0 PR4、ADR-038 §3）。(1) 「自分の変更を残す」は通常の競合・古い控えの競合のどちらでも `keepExternal: true` で保存し、B は照合にだけ使って成功するまで基準版にしない（残せずに競合へ戻ったとき、復旧用の控えが B を元にしたことにならないように）。(2) 残せなかったときの banner は「もう一度試す」「ディスクから再読込」「コピーを保存…」。「差分を見る」は比べる画面の入口と一緒に PR5 で足す。(3) エラーは `EXTERNAL_NOT_KEPT` / `EXTERNAL_TOO_LARGE` の 2 つに分け、再試行の有無を Frontend がコードだけで決められるようにした | Low |
| AUTO-137 | 競合の比べる画面からの決定（v0.3.0 PR5、ADR-038 §3）。(1) 「すべて自分の版」「すべて外部の版」は選択の一括変更ではなく、押すとそのまま決める（ADR-038 §3 が比べる画面からの決定として「この内容で決める」と並べているため）。(2) 「この内容で決める」は、選択がすべて自分なら「自分の変更を残す」、すべて外部なら「外部の版にする」（読み直すだけ）と同じ経路にし、混ざっているときだけ組み立てた本文を書く。(3) 開くときにディスクが通知より進んでいたら、読んだ版を B として覚える（見ている差分と決める相手をそろえる）。(4) 退避・記録・書き込みのどれかに失敗したら比べる画面を閉じ、競合の banner に理由を見せる。B 以降に変わったときだけ、閉じずに今の版で作り直す。(5) 部分的な取り込みの結果は、Editor の本文を 1 回の変更で置き換えて入れる（Ctrl+Z で本文は決める前に戻る。Front Matter は Metadata が持つので戻らない）。(6) 比べる画面の組み立ては Worker から受け取った 1 列の本文（CompareModel）から行う（`assembleFromModel`。`assembleResult` と同じ結果になることを単体テストで固定）。(7) B の重複通知を無視するのは版（mtime・大きさ・ハッシュ）が同じときだけ。保存 command の応答待ちに届いた同じ本文・違う版の通知（B、ふだんの保存なら基準の本文）は、応答のあとでディスクを書いた版と比べ、違えば外部変更として扱い直す。応答後（控えの削除待ち）は本物の変更として扱う（#116、PR #117 レビュー・再レビュー P1）。(9) 保存・競合解消の流れで確かめられなかったときは安全側に倒す。保存の応答待ちに同じ本文・違う版の通知を覚えたら、確かめ終わるまで saving のまま（離れられない）。ディスクが書いた版から変わっていた・版を読めなかったときは、黙って読み直さず（書いたばかりの本文が消える）、書いた本文で競合にし（「保存したあと、ファイルが外で変更されました。」/「…確かめられませんでした。」＋「差分を見て、残す内容を選んでください。」）、Editor・本文・控えをその本文にそろえる。開いている途中に届いた通知（変更・削除）が読んだ版と違えば、公開する前に読み直す（3 回読み直しても落ち着かなければ開かない。読めなければ何も公開しない）。書けた直後に原本が消えたら、作り直さず missing のまま、書いた本文を本文・控え・Editor に残す。決めずに戻るときは必ず live の控えを書き直し、書けなければ次の周期で再試行する。書き込みの途中で今の本文を捨てる操作（破棄して閉じる・ディスクから再読込）は、保存の決着を待ってから行い、本文が替わっていれば捨てずに今の本文でもう一度確かめる。比べる画面からの決定で読めなければ決めずに競合のまま（PR #117 再々レビュー P1）。(8) 競合の解消の保存の書き込み失敗は save_error にせず、競合と B を保って理由を banner に出す（「自分の変更を残す」も同じ。PR #117 レビュー P1） | Low |
| AUTO-138 | 原本への書込の未確定を、画面の `saveState` と別の状態機械（`src/domain/document/save-flow.ts`）に持つ（PR #117）。(1) 未確定のあいだの通知は、同じ版の重複に見えても捨てず、書けたあとディスクに聞く（ハッシュの照会が 1 回増えるが、書込の前後を区別できないため）。照会できなければ競合にする。(2) 比べる画面の決定を書いているあいだに本文へ追記があったら、どちらも黙って選ばず、原本に書けた決定を外部の版として競合に戻す（以前は追記を未保存として残し、autosave が決定を上書きした）。決定は `discarded/` にも退避し、退避できるまでは競合を終えない。(3) 部分的な取り込みは、決着と同じ同期区間で Editor に入れる。決めてから反映までは Editor を読み取り専用にし、比べる画面は閉じられるままにする（書込の応答が返らなくても戻れる）。(4) 範囲は保存・競合の解消・離脱の許可まで。open と rename は従来のまま | Low |
| AUTO-139 | 競合の比べる画面を開き始めてから閉じるまで、Editor を読み取り専用にする（PR #117、ADR-040）。(1) IME の変換中は確定か取り消しを待ってから始める（変換中の文字を捨てないため）。(2) 外部の版の読み込みが 10 秒返らなければあきらめ、「ファイルの今の内容を読み込めないため、差分を開けませんでした。」を出して入力できる状態に戻す。遅れた応答では開かない。10 秒は、遅いネットワークドライブの読み込みを待てて、止まったと感じる前に戻れる長さとして決めた。(3) 待つあいだも閉じる・移動するは止めない。(4) Entry JS の余裕を作るため、新規作成とファイル・フォルダを選んで開く操作を `sidebar-actions.ts` へ移した | Low |
| AUTO-140 | 変更履歴の一覧と戻す（v0.3.0 PR6、ADR-037 §4、PR #124）。(1) 一覧は Command Palette と同じ見た目の 2 段目（`palette-backdrop` / `palette`）で、行は「いつ」（1 時間未満は「N 分前」、今日・昨日は「今日 10:05」、それより前は日付）・きっかけ・保存済みの今の内容との字数の差。字数の差は上の行から 1 つずつ求め、UTF-8 で 1 MB を超える版と文書では出さない（開けば比べられる）。一覧を開いている間に保存済みの内容が替わったら（外部変更・保存）、差を消して求め直す。(2) Sidebar の行の「変更履歴…」は、その文書を開いてから一覧を出す（履歴は開いている文書の今の内容と比べるため）。今開いている文書の行なら開き直さずに一覧を出す（開き直すと保存を挟み、自動保存オフの未保存稿を原本に書く。競合・保存エラーの間は一覧も開けない）。初回の遅延読み込みを待つ間に文書が替わったら（開こうとしたときの path と loadId が違えば）開かない。(3) 比べている間に今の内容が変わったら（外部変更・入力）、新しい内容で比べ直して「今の内容が変わったため、比べ直しました。」と出す。見せていない内容を戻す相手にしない。戻す前の記録のあいだに変わったときも戻さない。(4) 本文も BOM・改行コードも同じ版では「この版に戻す」を無効にする。同じかどうかは差分の結果を待たずに文字で決める。差分を計算しているあいだも無効にし、計算できなかったときは違う版なら全体を戻せる。本文だけ同じなら「文字は同じで、BOM か改行コードだけが違います」と出して戻せる。CRLF と LF が混ざった版は、1 つの改行コードで保存し直すと版のバイト列に戻らないので、全体を戻さず「この版は改行コードが混ざっているため、全体は戻せません」と出し、選べるかたまりがあるときだけ「かたまりを選べば戻せます」と続ける。比べ直した知らせとは併記する（かたまりは今の文書の改行コードで戻す。ADR-037 §4・AC-S-5 に書いた）。行ごとの改行コードを保って保存するのは保存の経路全体の変更になるので、混ざった版が実際に問題になってから考える。(5) かたまりを選んだときだけ「選んだ部分を戻す」を出す。Front Matter は Editor の外に持つので、戻すときの付け替えを CodeMirror の取り消せる effect（`invertedEffects`）にし、本文の変更と同じ 1 回の変更として履歴に積む。Front Matter だけ違う版に戻しても `Ctrl+Z` 1 回で Front Matter だけが戻り、直前の本文の入力は消えない（競合の決着も同じ経路）。付け替えたあとにメタデータ（Fields / Raw）で Front Matter を替えたら、文書の変化から見つけて同じ履歴に 1 回の変更として積む。古い付け替えの Undo / Redo が後の変更を上書きせず、新しい変更で古い Redo は効かなくなる（Raw の 1 打鍵が 1 回分になる。版を戻す・競合を決着する・「Metadata を追加」のどれかをする前は、今までどおり履歴に入れない）。「Metadata を追加」は、閉じフェンスのあとの空行が本文に入るので、本文と Front Matter を 1 回の変更として Editor に出す（`Ctrl+Z` 1 回で新設が取り消せる）。Raw に書いた `---` で本文との境目が動いたときも、同じ 1 回の変更で本文を合わせる。BOM・改行コードだけを戻したときは空の Undo 項目を作らず、その後のメタデータ変更から積む。この拡張は初めて使うときに `appendConfig` で入れる（Entry JS に足さない）。(6) 履歴の command（`native-bridge/history.ts`）と比べる画面は遅延読み込みにし、Entry JS を上限 110 kB の内に収める（G-010。PR #124 のレビュー対応後 109.987 kB で、余りは 13 バイト。次に Entry へ足すときは先に何かを遅延読み込みへ移す） | Low |
| AUTO-141 | Front Matter と本文の境目（#128）。(1) 閉じフェンスで終わる文書は末尾改行の無いまま持ち、本文があるあいだだけ区切りの改行を補う。本文を空に戻すと、開いたときの内容に戻る。メタデータの編集でも末尾改行を足さない。(2) 本文に手で書いた Front Matter は、開き直すかメタデータで編集するまで Editor にも残す（入力の途中で本文から消さない）。メタデータで編集したときに Editor から外し、この移し替えは Undo の対象にしない（履歴の拡張を読み込んだ Editor では従来どおり 1 回の変更として戻せる） | Low |
| AUTO-142 | カーソルのある表のその場桁揃え整形（IDEA-019 / AC-C-28）。(1) 常設 UI・設定項目・Toast は増やさず、カーソルがトップレベルの有効な GFM 表の中にあるときだけコマンドパレットと本文右クリックメニューに「表を整形」を出す（Read モード・表の外・readOnly・IME の `compositionStarted` / `composing` 中・見出し/区切りと列数が合わない表や余分なセルがある行を含む表・`MAX_CELLS` 超・整形後の見積り出力長が `MAX_FORMATTED_CHARS`（500,000 文字）を超える表は候補にも実行対象にもしない）。表の境界は Lezer や `table` 無効パーサではなく `renderMarkdown` と同じフル構成の `parseGfmAst`（`remark-parse` + `remark-gfm`）により決定する。空行をまたぐ先行文脈は手書き状態機械を使わず、空行区切りクラスタ単位の `TOP_LEVEL_IDLE` リセット＋純閉鎖クラスタ（トリガーなし・1 行閉じ済み HTML コメント・単一閉じ済みフェンス）の 0 回パース高速スキップ＋反復行の同型圧縮＋`TOP_LEVEL_IDLE` クラスタ遷移 LRU キャッシュ＋本物の `parseGfmAst` による最小スケルトン評価で確定し、表本体は行ループ内で `parseGfmAst` を一切呼ばず `micromark` 準拠の線形継続判定＋`MAX_CELLS` 超過時の即打ち切り＋見つかった 1 件のみ先行スケルトン付きで `parseGfmAst` 最大 1 回で確定する。これにより、セクション全体や無関係な巨大クラスタ・先行編集後を同期解析せず、表外の 4 空白/タブのインデントコード・脚注定義・4 字下げ区切り行・先行 GFM 表直後の `2.` リストや単独 HTML タグ・空行またぎ複合ブロック等を巻き込まない（安全上限超過などで境界が確定できなければ候補・実行を止める）。(2) セル区切りのトリムは GFM に合わせ両端から ASCII の半角空白・タブだけを線形走査で除き（正規表現バックトラッキングを避け、全角空白 U+3000 や NBSP・長い内部空白を保つ）。表示幅は全角 2 桁・半角 1 桁・結合記号等（`\p{Mn}` / `\p{Me}` / `\p{Cf}`・ハングル中終声）0 桁で数え、補助面の仮名（U+1B000〜U+1B2FF）も 2 桁とする。各列の最小幅は 3（`---` / `:--` / `--:` / `:-:`）。既存の GUI テーブル編集（`formatTable` / ADR-031）の出力と `table.ts` は変えず、純粋ロジックは `src/domain/document/table-format.ts` に分けて将来の IDEA-011 と共有できるようにした。(3) すでに揃っている表ではトランザクションを発行せず dirty にしない。整形後は同じ行・近い列へカーソルを保ち、1 回の `Ctrl+Z` で元に戻せる。すべて既存の遅延読み込みチャンク（`AppCommandPalette` / `EditorContextMenu`）側に収め、Entry JS（G-010）を増やさない | Low |
