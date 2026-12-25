# Acceptance Criteria

> 「何をもって完成とするか」を固定する。  
> Prototypeの見た目だけ一致していても、ここを満たさなければ完了ではない。

**ID**: `AC-<節の英字>-<番号>`。各項目の先頭に書く。例: `AC-J-3` は「J. Save」の「Autosave成功で消える」。
E2E のテスト名はこの ID で始める（`test-strategy.md` §11）。ID は位置ではなく項目に付いた名前なので、一度付けた ID は変えない。
新しい項目は節の末尾へ、その節で未使用の次の番号で足す。項目をやめるときは行を残して取り消し線にする。

**状態**: 各項目の末尾に ` — ` で区切って書く。

| 書き方 | 意味 |
|---|---|
| ``- [x] AC-… — 根拠: `file::テスト名の一部`, …`` | 実装済みで、自動テストが裏付ける。根拠は `guards.md` の場所と同じ記法（Rust は `::fn 名前`） |
| `- [ ] AC-… — テストなし` | 実装済みだが自動テストが無い |
| `- [ ] AC-… — 未実装` | まだ実装していない |
| `- [ ] AC-… — 実機確認` | 見た目・OS 統合・IME など、自動テストより実機で確かめるもの |

続けて `#NN` で issue を、`（…）` で補足を書いてよい。自動テストを足したら `[x]` にして根拠を書く。
`npm run check:drift`（G-003）が、ID の形と重複、状態の書き忘れ、根拠の実在（E2E を根拠にするときはテスト名にその ID が入っていること）、
テスト名の AC ID が実在する項目を指すことを確かめる。

## A. Shell / Layout

- [ ] AC-A-1 Sidebarは通常226px — テストなし
- [ ] AC-A-2 Collapse時64px — テストなし
- [x] AC-A-3 SidebarはContent Area上端から下端まで連続 — 根拠: `e2e/appearance.spec.ts::AC-A-3 AC-A-5:`
- [ ] AC-A-4 Settingsは最下部 — テストなし
- [x] AC-A-5 Settings上に不要なDividerがない — 根拠: `e2e/appearance.spec.ts::AC-A-3 AC-A-5:`
- [ ] AC-A-6 Top barは70px、低い窓では54px — テストなし
- [ ] AC-A-7 Status barは38px、低い窓では30px — テストなし
- [ ] AC-A-8 `FILES`文字列がない — テストなし
- [ ] AC-A-9 Logo placeholderがない — テストなし
- [ ] AC-A-10 Tabsがない — テストなし
- [x] AC-A-11 Breadcrumbがある — 根拠: `e2e/workspace-and-save.spec.ts::AC-B-16 AC-A-11:`

---

## B. Sidebar

- [x] AC-B-1 Notes header右にNew Note `+` — 根拠: `e2e/workspace-and-save.spec.ts::AC-B-1 AC-N-3:`
- [x] AC-B-2 Archive区分がある — 根拠: `e2e/archive-pin.spec.ts::AC-B-2 AC-B-23:`
- [x] AC-B-3 Active fileが明確 — 根拠: `e2e/appearance.spec.ts::AC-B-3:`
- [ ] AC-B-4 Long filenameは折返さない — テストなし
- [ ] AC-B-5 Long filenameはellipsis — テストなし
- [ ] AC-B-6 省略時Hoverでフルファイル名Tooltip — テストなし
- [ ] AC-B-7 Keyboard focusでもTooltip — テストなし
- [ ] AC-B-8 TooltipはBrowser native `title`だけに依存しない — テストなし
- [x] AC-B-9 Dirty fileは右側にdot — 根拠: `e2e/workspace-and-save.spec.ts::AC-B-9 AC-B-10`
- [x] AC-B-10 Clean時dotが消える — 根拠: `e2e/workspace-and-save.spec.ts::AC-B-9 AC-B-10`
- [x] AC-B-11 Status barにSaved文字を出さない — 根拠: `e2e/workspace-and-save.spec.ts::AC-J-4 AC-B-11:`
- [ ] AC-B-12 Collapse時に操作可能なIcon railが残る — テストなし
- [ ] AC-B-13 Collapse時Settingsは最下部 — テストなし
- [x] AC-B-14 Rail と Sidebar のアイコンにホバーまたは Keyboard focus すると、名前（ショートカットがあればそれも）が Tooltip で表示される（ADR-027） — 根拠: `src/features/sidebar/Sidebar.test.tsx::アイコンにホバーすると、名前とショートカットが Tooltip で出る`
- [x] AC-B-15 Rail の Archive アイコンを押すと、Archive 区分が開いた状態で Sidebar が開く（ADR-023 §6） — 根拠: `src/features/sidebar/Sidebar.test.tsx::アーカイブを押すと、Archive 区分が開いた状態で Sidebar が開く`
- [x] AC-B-16 サブフォルダを持つWorkspaceでも全ての`.md`へ到達できる（U-024） — 根拠: `e2e/workspace-and-save.spec.ts::AC-B-16 AC-A-11:`, `src/services/workspace-service/tree.test.ts::入れ子のフォルダを両方開くと深い階層まで出す`
- [x] AC-B-17 ignore対象（dotfolder / `node_modules` / `.quiet`）が一覧に出ない（U-024） — 根拠: `src-tauri/src/filesystem/scan.rs::fn skips_ignored_directories`
- [x] AC-B-18 Notes / Archive の各階層で、フォルダ行が名前順に先に並び、ファイル行が作成日時の新しい順に続く（ADR-019） — 根拠: `src/services/workspace-service/tree.test.ts::フォルダ行が先、ファイル行が後（ADR-019）`, `src/services/workspace-service/tree.test.ts::同じ階層のファイルは作成日時の新しい順（ADR-019）`, `src/services/workspace-service/tree.test.ts::フォルダは大小文字を区別せず名前順に並び`
- [x] AC-B-19 保存しても、そのファイルの並び位置が変わらない（ADR-019） — 根拠: `src-tauri/src/filesystem/atomic.rs::fn keeps_creation_time_across_overwrite`, `src/services/workspace-service/tree.test.ts::同じ階層のファイルは作成日時の新しい順（ADR-019）`
- [ ] AC-B-20 既定では作成日時が出ない（ADR-019） — テストなし
- [ ] AC-B-21 Appearance「作成日時を表示」を on にすると、ファイル行の右端に `yyyy-mm-dd hh:mm` が出る（ADR-019） — テストなし
- [ ] AC-B-22 Recent の行には作成日時が出ない（ADR-019） — テストなし
- [x] AC-B-23 Archive 区分は既定で閉じており、見出しを押すと開閉する（ADR-023） — 根拠: `e2e/archive-pin.spec.ts::AC-B-2 AC-B-23:`
- [x] AC-B-24 Archive 内のノートを開くと Archive 区分が開き、その後は手動で閉じられる（ADR-023） — 根拠: `e2e/archive-pin.spec.ts::AC-B-24:`
- [ ] AC-B-25 開閉状態は保存されず、起動時は常に閉じた状態となる（ADR-023） — テストなし
- [x] AC-B-26 Ctrl+クリックでファイル行の選択が増減し、ノートは開かない（ADR-024） — 根拠: `src/domain/document/selection.test.ts::Ctrl+クリックで選択に足す`, `src/domain/document/selection.test.ts::Ctrl+クリックは選択済みの行を外す`
- [x] AC-B-27 Shift+クリックで起点からその行までが選択される（上下どちらの向きでも同様）（ADR-024） — 根拠: `src/domain/document/selection.test.ts::Shift+クリックは起点からその行までを選ぶ`, `src/domain/document/selection.test.ts::Shift+クリックは起点より上の行へも効く`
- [x] AC-B-28 修飾キーなしのクリックでノートを開き、選択を解除する（ADR-024） — 根拠: `src/domain/document/selection.test.ts::修飾キーなしのクリックは選択を解除する`
- [x] AC-B-29 選択中の行は Active 行と区別できる（ADR-024） — 根拠: `e2e/sidebar-multi-select.spec.ts::AC-B-29 AC-B-30:`
- [x] AC-B-30 選択範囲内を右クリックすると件数付きの一括メニューが表示され、選択範囲外を右クリックすると 1 件のメニューに戻る（ADR-024） — 根拠: `e2e/sidebar-multi-select.spec.ts::AC-B-29 AC-B-30:`
- [x] AC-B-31 複数のノートを一括でアーカイブでき、Toast の「元に戻す」でその一覧だけが元に戻る（ADR-024） — 根拠: `e2e/sidebar-multi-select.spec.ts::AC-B-31:`
- [x] AC-B-32 Escape キーの押下または Workspace の切り替えで選択が解除される（ADR-024） — 根拠: `e2e/sidebar-multi-select.spec.ts::AC-B-32:`

---

## C. Editor

- [x] AC-C-1 Markdownを編集できる — 根拠: `e2e/workspace-and-save.spec.ts::AC-B-10 AC-C-1:`
- [ ] AC-C-2 IME日本語入力で文字欠落しない — 実機確認（本物の Microsoft IME の変換候補と確定は OS の IME が扱い、CDP から操作できない。合成入力は #74 の `e2e-native/file-io.spec.ts::AC-C-2 AC-J-3: 合成 IME` で検査する。実機確認は test-strategy.md §5 と IMPLEMENTATION-DECISIONS.md の検証状況を見る）
- [x] AC-C-3 Undo / Redo — 根拠: `src/features/editor/table-edit.test.ts::挿入は1操作で取り消し・やり直しでき`
- [ ] AC-C-4 Selection — テストなし
- [ ] AC-C-5 Copy / Paste — テストなし（貼り付けは単体テストあり、コピーが無い）
- [x] AC-C-6 Find — 根拠: `e2e/search.spec.ts::AC-C-6: Ctrl+F`
- [x] AC-C-7 Markdown syntax punctuationが控えめにhighlight — 根拠: `e2e/appearance.spec.ts::AC-C-7 AC-C-8:`
- [x] AC-C-8 本文が多色になりすぎない — 根拠: `e2e/appearance.spec.ts::AC-C-7 AC-C-8:`（コードを除く本文の文字色が、見出し・本文・記号・リンクの 4 色に収まること）
- [x] AC-C-9 Titleの`g`,`y`,`p`,`q`等descenderが欠けない — 根拠: `e2e/appearance.spec.ts::AC-C-9:`
- [ ] AC-C-10 長いTitleが固定高で切り取られない（折り返す） — テストなし
- [ ] AC-C-11 Line wrap ON/OFF — テストなし
- [ ] AC-C-12 Tab width setting — テストなし
- [x] AC-C-13 日本語入力で `Ｑｕｉｅｔ１２` と確定すると `Quiet12` に変換され、カーソルより前の全角は変更されない（ADR-022） — 根拠: `src/features/editor/fullwidth-input.test.ts::確定した範囲だけが半角になり、カーソルより前の全角は触られない`
- [x] AC-C-14 Editor「区切り記号も半角にする」を on にすると `１２：３０` が `12:30` に変換され、off（既定）では `12：30` のまま維持される（ADR-022） — 根拠: `src/features/editor/fullwidth-input.test.ts::区切り記号は既定では全角のまま、separators=true なら半角`
- [x] AC-C-15 本文を右クリックした際、WebView の既定メニューではなく Quiet のメニューが表示される（ADR-025） — 根拠: `src/features/editor/EditorContextMenu.test.tsx::既定のメニューを止め、選択の外ならカーソルをそこへ移す`
- [x] AC-C-16 選択範囲外を右クリックするとカーソルがその位置へ移動し、選択範囲内では選択状態が維持される（ADR-025） — 根拠: `src/features/editor/EditorContextMenu.test.tsx::既定のメニューを止め、選択の外ならカーソルをそこへ移す`, `src/features/editor/EditorContextMenu.test.tsx::選択の中なら選択を保つ`
- [x] AC-C-17 非選択時は切り取り・コピー、履歴がないときは元に戻す・やり直すを押下できない（ADR-025） — 根拠: `src/features/editor/EditorContextMenu.test.tsx::履歴が無いと元に戻すを押せない`, `src/features/editor/EditorContextMenu.test.tsx::選択が無いと切り取りを押せず`
- [x] AC-C-18 非選択時に太字を押すと記号のみが挿入され、カーソルが記号の内側に入る（ADR-025） — 根拠: `src/features/editor/EditorContextMenu.test.tsx::選択が無くても太字を押すと記号だけ入り、カーソルが内側へ来る`
- [x] AC-C-19 太字を 2 回適用すると `**` が外れ、引用・箇条書き・チェックリストは選択した全行に付与され、全行に付与されている場合は解除される（ADR-025） — 根拠: `src/domain/document/inline-format.test.ts::記号ごと選んでいるときは外す`, `src/domain/document/line-prefix.test.ts::選択に掛かるすべての行へ付ける`, `src/domain/document/line-prefix.test.ts::全行が接頭辞を持つときだけ外す`
- [x] AC-C-20 テキストを選択して「"◯◯" を検索」を押下すると、その語が入力された状態で Find bar が開く（ADR-025） — 根拠: `src/features/editor/EditorContextMenu.test.tsx::検索は選択文字列を渡す`
- [x] AC-C-21 折り返しを有効にした状態で長いリスト項目を書くと、2行目以降が本文の頭に揃う（ADR-026） — 根拠: `src/features/editor/list-layout.test.ts::marker の後ろの本文の桁にそろえる`
- [x] AC-C-22 入れ子の箇条書き項目にカーソルを置いた際、同じ深さの兄弟の marker だけが濃く表示され、別の深さへ移動すると濃く表示される marker もその深さへ移る（ADR-028） — 根拠: `src/features/editor/list-layout.test.ts::カーソルのある項目の兄弟を濃くし、同じリストのほかの深さを薄くする`
- [ ] AC-C-23 Large documentで入力が実用速度 — 実機確認（入力の速さは実時間で、CI ランナーの速さで揺れるため決定論的な合否にできない。長文で処理量が増える退行は G-023 が見る）
- [x] AC-C-24 右クリックでテーブルを挿入できる。Live ではクリックしたセルから編集できる（ADR-031） — 根拠: `e2e/live-table-palette.spec.ts::AC-C-24:`, `src/features/editor/table-edit.test.ts::Live のセルを押すと表の範囲とセル番号を渡す`
- [x] AC-C-25 表の行・列の追加削除、配置、タブ区切り貼り付けに対応する。確定した表は1回で Undo できる — 根拠: `src/domain/document/table.test.ts::列・行の挿入と削除はアラインメントと一緒に動かす`, `src/domain/document/table.test.ts::複数セルの貼り付けは必要な範囲を広げて反映する`, `src/features/editor/table-edit.test.ts::挿入は1操作で取り消し・やり直しでき`
- [x] AC-C-26 表を開いただけでは本文を書き換えない。編集中に再読込した文書への上書きを防ぐ — 根拠: `src/features/editor/EditorContextMenu.test.tsx::テーブル挿入のメニューを開く操作だけでは選択文字列を変更しない`, `src/features/editor/table-edit.test.ts::ダイアログを開いた後に本文が変わった場合は置き換えない`
- [x] AC-C-27 コマンドパレットから「文字数と読了時間」を実行すると、Front Matter を除いた本文（選択範囲があれば選択範囲）の文字数と読了目安を Toast で一時表示し、常設 UI を増やさない — 根拠: `e2e/command-palette.spec.ts::AC-C-27:`, `src/domain/document/reading-time.test.ts::AC-C-27:`
- [x] AC-C-28 コマンドパレットまたは本文右クリックから「表を整形」を実行すると、カーソル位置の GFM 表だけを全角・半角幅に合わせて桁揃えし、1 回の Undo で元に戻せる。表の外では候補に出さず、常設 UI・設定項目・Toast を増やさない（IDEA-019） — 根拠: `src/domain/document/table-format.test.ts::AC-C-28:`, `src/features/editor/table-edit.test.ts::AC-C-28:`, `src/features/editor/EditorContextMenu.test.tsx::AC-C-28:`, `e2e/live-table-palette.spec.ts::AC-C-28:`

---

## D. View modes

- [x] AC-D-1 Write（Live / Source）をキーボードとポインタで選べる — 根拠: `e2e/view-modes.spec.ts::AC-D-1 AC-D-5 AC-D-6:`, `src/features/shell/TopBar.test.tsx::Live の選択メニューをキーボード操作でき`
- [x] AC-D-2 Live では編集中の段落だけ記号が現れ、離れると整形表示へ戻る — 根拠: `src/domain/document/live-markdown.test.ts::カーソルの段落だけを開き`
- [x] AC-D-3 表・画像・コードの原文に移動できる。タスクの変更を Undo できる — 根拠: `src/features/editor/live-markdown.test.ts::AC-D: タスクのチェックは移動後も`, `src/features/editor/live-markdown.test.ts::AC-D: コードと表はクリックで該当箇所の原文へ戻り`
- [x] AC-D-4 編集方式の切り替えだけでは文書を変更せず、履歴・選択を保つ — 根拠: `e2e/live-table-palette.spec.ts::AC-D-1 AC-D-4:`, `src/features/editor/live-markdown.test.ts::AC-D: 表示だけを切り替え、選択・履歴・原文を維持する`
- [x] AC-D-5 Split — 根拠: `e2e/view-modes.spec.ts::AC-D-1 AC-D-5 AC-D-6:`
- [x] AC-D-6 Read — 根拠: `e2e/view-modes.spec.ts::AC-D-1 AC-D-5 AC-D-6:`, `e2e/view-modes.spec.ts::AC-D-6: Read の本文幅`
- [ ] AC-D-7 Split時Editor paneに縦スクロール1本 — テストなし
- [ ] AC-D-8 Split時Preview paneに縦スクロール1本 — テストなし
- [ ] AC-D-9 Editor内部にNested vertical scrollbarが出ない — テストなし
- [x] AC-D-10 View switchでEditor textが消失しない — 根拠: `e2e/view-modes.spec.ts::AC-D-10:`
- [ ] AC-D-11 Split resize後にEditor layoutが正しく再計算 — テストなし

---

## E. Preview

- [x] AC-E-1 Heading — 根拠: `src/domain/document/markdown.test.ts::本文の # を H1 のまま描画する`
- [x] AC-E-2 Paragraph — 根拠: `src/domain/document/markdown.test.ts::段落の区切りは変えない`
- [ ] AC-E-3 List — テストなし
- [ ] AC-E-4 Blockquote — テストなし
- [x] AC-E-5 Inline code — 根拠: `src/domain/document/markdown.test.ts::inline code は highlight の対象にしない`
- [x] AC-E-6 Fenced code — 根拠: `src/domain/document/markdown.test.ts::コードフェンスを描画する`
- [x] AC-E-7 Link — 根拠: `src/domain/document/markdown.test.ts::外部リンクへ印を付ける`
- [ ] AC-E-8 Horizontal rule — テストなし
- [x] AC-E-9 Markdown table — 根拠: `src/domain/document/markdown.test.ts::テーブルを描画する`
- [ ] AC-E-10 Table横幅超過時だけ横scroll — テストなし
- [x] AC-E-11 Preview上部に`PREVIEW`ラベルがない — 根拠: `e2e/view-modes.spec.ts::AC-E-11 AC-G-15:`
- [x] AC-E-12 Dark themeでも可読 — 根拠: `src/ui/tokens/palettes.test.ts::AC-E-12: Dark theme の全 8 配色で Preview の文字・見出し・引用・リンク・コードが 4.5:1 以上で可読`
- [x] AC-E-13 本文の`#`がPreviewでもH1のまま（降格しない） — 根拠: `src/domain/document/markdown.test.ts::本文の # を H1 のまま描画する`
- [x] AC-E-14 相対パスの画像が表示される（U-023） — 根拠: `src/domain/document/markdown.test.ts::相対画像を asset URL へ変換する`, `src/features/editor/live-markdown.test.ts::AC-E: 画像は Preview と同じ制約で表示し`
- [ ] AC-E-15 外部linkがWebView内で遷移しない（U-023） — テストなし（外部リンクへの印は単体テストあり、遷移の阻止が無い）
- [x] AC-E-16 Raw HTMLの扱いが仕様通り（U-023） — 根拠: `src/domain/document/markdown.test.ts::script を除去する`, `src/domain/document/markdown.test.ts::on* 属性を除去する`, `src/domain/document/markdown.test.ts::javascript: リンクを許可しない`

---

## F. TOC

- [x] AC-F-1 Top bar iconからOpen — 根拠: `e2e/toc.spec.ts::AC-F-1 AC-F-2 AC-F-3 AC-F-4:`
- [x] AC-F-2 常時表示されない — 根拠: `e2e/toc.spec.ts::AC-F-1 AC-F-2 AC-F-3 AC-F-4:`
- [x] AC-F-3 Headingから自動生成 — 根拠: `e2e/toc.spec.ts::AC-F-1 AC-F-2 AC-F-3 AC-F-4:`, `src/domain/document/markdown.test.ts::コードフェンス内の # を見出しにしない`
- [x] AC-F-4 階層が分かる — 根拠: `e2e/toc.spec.ts::AC-F-1 AC-F-2 AC-F-3 AC-F-4:`
- [ ] AC-F-5 Long headingはtruncate — テストなし
- [x] AC-F-6 ClickでEditorの対象位置へ移動 — 根拠: `e2e/toc.spec.ts::AC-F-6:`
- [x] AC-F-7 ReadではPreviewへ移動 — 根拠: `e2e/toc.spec.ts::AC-F-7:`
- [ ] AC-F-8 Splitでは適切に両側を扱う — テストなし
- [x] AC-F-9 Esc / outside clickで閉じる — 根拠: `e2e/toc.spec.ts::AC-F-9: Esc`, `e2e/toc.spec.ts::AC-F-9: 外側`

---

## G. Front Matter

- [x] AC-G-1 Front Matterを認識 — 根拠: `e2e/frontmatter.spec.ts::AC-G-1 AC-G-2:`, `src/domain/document/frontmatter.test.ts::--- で閉じた Front Matter を切り出す`
- [x] AC-G-2 Collapsed時`メタデータ · N 項目`。Live ではタグ・状態・作成日を要約する（ADR-030） — 根拠: `e2e/frontmatter.spec.ts::AC-G-1 AC-G-2:`, `e2e/frontmatter.spec.ts::AC-G-2: Live`
- [x] AC-G-3 Fields view — 根拠: `e2e/frontmatter.spec.ts::AC-G-3 AC-G-5`
- [x] AC-G-4 Raw view — 根拠: `e2e/frontmatter.spec.ts::AC-G-4 AC-G-9:`
- [x] AC-G-5 title — 根拠: `e2e/frontmatter.spec.ts::AC-G-3 AC-G-5`
- [x] AC-G-6 tags — 根拠: `e2e/frontmatter.spec.ts::AC-G-6`
- [x] AC-G-7 status — 根拠: `e2e/frontmatter.spec.ts::AC-G-7`
- [x] AC-G-8 created — 根拠: `e2e/frontmatter.spec.ts::AC-G-8`
- [x] AC-G-9 `title` キーがあってもTitle UIの表示が変わらない — 根拠: `e2e/frontmatter.spec.ts::AC-G-4 AC-G-9:`
- [x] AC-G-10 Titleを編集してもFront Matterが増えない — 根拠: `e2e/frontmatter.spec.ts::AC-G-10:`
- [x] AC-G-11 Unknown YAML keyを失わない — 根拠: `src/app/frontmatter-boundary.test.tsx::通常読込のあと 1 文字ずつ入力して保存しても、YAML が残る`, `src/app/frontmatter-boundary.test.tsx::Raw で境界を動かして保存したあと本文へ追記し`, `e2e/frontmatter.spec.ts::AC-G-11:`, `e2e-native/file-io.spec.ts::AC-G-11: Raw で Front Matter の境界を動かして保存したあと`, `e2e-native/file-io.spec.ts::AC-G-11 AC-G-12: 末尾改行なしの Front Matter だけの文書へ`, `src/domain/document/frontmatter.test.ts::未知キー・コメント・引用符を保持する`
- [x] AC-G-12 YAML commentsを可能な限り保持 — 根拠: `src/domain/document/frontmatter.test.ts::未知キー・コメント・引用符を保持する`, `src/domain/document/frontmatter.test.ts::触っていない行を 1 文字も変えない`, `e2e-native/file-io.spec.ts::AC-G-11 AC-G-12: 末尾改行なしの Front Matter だけの文書へ`
- [x] AC-G-13 Invalid YAML入力を勝手に破棄しない — 根拠: `e2e/frontmatter.spec.ts::AC-G-13 AC-G-14:`, `src/domain/document/frontmatter.test.ts::壊れた YAML を勝手に直さない`
- [x] AC-G-14 Invalid時にFeedback — 根拠: `e2e/frontmatter.spec.ts::AC-G-13 AC-G-14:`
- [x] AC-G-15 PreviewにRaw YAMLを見せない — 根拠: `e2e/view-modes.spec.ts::AC-E-11 AC-G-15:`

---

## H. Theme

- [x] AC-H-1 System — 根拠: `src/services/settings-service/theme.test.ts::システム連動時だけ OS の明暗に追従し`
- [ ] AC-H-2 Light — テストなし
- [ ] AC-H-3 Dark — テストなし
- [ ] AC-H-4 DarkがCSS inversionではない — テストなし
- [x] AC-H-5 既定の Mist の canvas は Light `#fdfefb`、Dark `#1b2425` — 根拠: `src/ui/tokens/palettes.test.ts::AC-H-5: 既定の Mist の canvas は Light #fdfefb、Dark #1b2425`
- [x] AC-H-6 8色 × 2モードで見本と実際の配色が一致し、文字のコントラストは 4.5:1 以上 — 根拠: `src/ui/tokens/palettes.test.ts::AC-H-6 AC-M-7: %s の全 8 配色で見本と画面が一致し、小さな文字も 4.5:1 以上を満たす`
- [x] AC-H-7 明暗の切り替えで配色を維持し、配色の変更で明暗設定を維持する — 根拠: `e2e/live-table-palette.spec.ts::AC-H-7:`, `src/services/settings-service/theme.test.ts::システム連動時だけ OS の明暗に追従し、選んだ配色を維持する`
- [x] AC-H-8 既存の設定では配色のみ Mist を補い、再起動後も選択を復元する — 根拠: `src/services/settings-service/theme.test.ts::既存のダーク設定を保ち、配色がない場合は Mist で開く`, `src/services/settings-service/theme.test.ts::未知の値は既定値に戻し、他の設定は保持する`
- [x] AC-H-9 画面の配色によらず PDF の紙面は Mist の Light を基準にする — 根拠: `src/ui/tokens/palettes.test.ts::PDF の紙面はダークの別配色でも Mist のライトを使う`
- [x] AC-H-10 Accentをlarge surfaceに使わない — 根拠: `e2e/appearance.spec.ts::AC-H-10:`（8 配色 × Light / Dark）
- [x] AC-H-11 Theme選択を再起動後も保持 — 根拠: `src/services/settings-service/theme.test.ts::AC-H-11 AC-O-3: Theme・配色・設定が保存後の再起動で復元される`, `src/app/App.test.tsx::AC-O-3 AC-H-11: 再起動時に保存済みの設定・Theme・最終選択ファイルを復元する`, `src-tauri/src/settings/mod.rs::fn ac_o_3_ac_h_11_round_trips_settings_theme_palette_and_last_opened`
- [x] AC-H-12 SystemはOS theme変更へ追従 — 根拠: `src/services/settings-service/theme.test.ts::システム連動時だけ OS の明暗に追従し`

---

## I. Settings

- [x] AC-I-1 Sidebar最下部から開く — 根拠: `e2e/settings.spec.ts::AC-I-1 AC-I-2 AC-I-3:`
- [x] AC-I-2 Slider controls icon — 根拠: `e2e/settings.spec.ts::AC-I-1 AC-I-2 AC-I-3:`
- [x] AC-I-3 一般 / エディタ / 外観 — 根拠: `e2e/settings.spec.ts::AC-I-1 AC-I-2 AC-I-3:`, `src/features/settings/SettingsModal.test.tsx::AC-I-3: 一般 / エディタ / 外観 の 3 セクションを切り替えられる`
- [x] AC-I-4 完了で閉じる — 根拠: `e2e/settings.spec.ts::AC-I-4 AC-I-6 AC-I-7 AC-I-8:`, `src/features/settings/SettingsModal.test.tsx::AC-I-4 AC-I-6 AC-I-7 AC-I-8:`
- [x] AC-I-5 カラーテーマを矢印キーで切り替えたとき、フォーカスが選択した見本に残る — 根拠: `e2e/settings.spec.ts::AC-I-5:`, `src/features/settings/SettingsModal.test.tsx::AC-I-5:`
- [x] AC-I-6 Escで閉じる — 根拠: `e2e/settings.spec.ts::AC-I-4 AC-I-6 AC-I-7 AC-I-8:`, `src/features/settings/SettingsModal.test.tsx::AC-I-4 AC-I-6 AC-I-7 AC-I-8:`
- [x] AC-I-7 Backdrop clickで閉じる — 根拠: `e2e/settings.spec.ts::AC-I-4 AC-I-6 AC-I-7 AC-I-8:`, `src/features/settings/SettingsModal.test.tsx::AC-I-4 AC-I-6 AC-I-7 AC-I-8:`
- [x] AC-I-8 Modal内focus management — 根拠: `e2e/settings.spec.ts::AC-I-4 AC-I-6 AC-I-7 AC-I-8:`, `e2e/settings.spec.ts::AC-M-3 AC-I-8:`, `src/features/settings/SettingsModal.test.tsx::AC-I-4 AC-I-6 AC-I-7 AC-I-8:`
- [x] AC-I-9 Setting変更時の一時Saved feedback — 根拠: `e2e/settings.spec.ts::AC-I-9 AC-I-10:`, `src/features/settings/SettingsModal.test.tsx::AC-I-9:`
- [x] AC-I-10 文書Saved状態と混同しない — 根拠: `e2e/settings.spec.ts::AC-I-9 AC-I-10:`

---

## J. Save

- [x] AC-J-1 EditでDirty — 根拠: `e2e/workspace-and-save.spec.ts::AC-J-1 AC-J-2 AC-J-3`
- [x] AC-J-2 Dirty dotが出る — 根拠: `e2e/workspace-and-save.spec.ts::AC-J-1 AC-J-2 AC-J-3`
- [x] AC-J-3 Autosave成功で消える — 根拠: `e2e/workspace-and-save.spec.ts::AC-J-1 AC-J-2 AC-J-3`, `e2e-native/file-io.spec.ts::AC-J-3 AC-J-9 AC-J-10 AC-J-11:`, `e2e-native/file-io.spec.ts::AC-C-2 AC-J-3: 合成 IME`
- [x] AC-J-4 `Ctrl/Cmd+S`で即時save — 根拠: `e2e/workspace-and-save.spec.ts::AC-J-4 AC-B-11:`, `e2e-native/file-io.spec.ts::AC-J-4: 自動保存オフでも`
- [x] AC-J-5 Atomic write — 根拠: `src-tauri/src/filesystem/atomic.rs::fn leaves_no_temp_file_behind`, `src-tauri/src/filesystem/atomic.rs::fn overwrites_existing_file`, `src-tauri/src/filesystem/atomic.rs::fn ac_j_5_sync_failure_preserves_original_and_cleans_temp`, `src-tauri/src/filesystem/atomic.rs::fn ac_j_5_checked_rename_failure_preserves_original_and_cleans_temp`
- [x] AC-J-6 Save failureでDirty contentを保持 — 根拠: `src/services/document-service/document-service.test.ts::AC-J: 保存に失敗したら切替も終了もせず、再試行まで本文を保持する`, `e2e-native/file-io.spec.ts::AC-J-6 AC-J-7 AC-J-8:`
- [x] AC-J-7 Save failureを明示通知 — 根拠: `e2e/workspace-and-save.spec.ts::AC-J-7:`, `e2e-native/file-io.spec.ts::AC-J-6 AC-J-7 AC-J-8:`
- [x] AC-J-8 Window close時に保存安全性を確認 — 根拠: `src/features/shell/use-document-close.test.tsx::AC-J: 終了を許可する前に最新の本文を保存し`, `src/features/shell/use-document-close.test.tsx::AC-J: 保存失敗時は、退避のキャンセル・失敗・終了の取り消しで変更を失わない`, `src/services/document-service/recovery.test.ts::AC-J-8 AC-O-1: 破棄して閉じた本文を再オープンで復元しない`, `src/services/document-service/recovery.test.ts::AC-J-8 AC-O-1: 破棄して閉じる退避中に定期書込が発火`, `src/services/document-service/recovery.test.ts::AC-J-8 AC-O-1: 終了しなかったときは版照会完了後も最新の復元候補を残す`, `src/services/document-service/recovery.test.ts::AC-J-8 AC-O-1: 退避中に始まった IME 入力を失わない`, `e2e-native/file-io.spec.ts::AC-J-6 AC-J-7 AC-J-8:`
- [x] AC-J-9 保存時にline endingを変換しない（LF / CRLFを保持） — 根拠: `e2e-native/file-io.spec.ts::AC-J-3 AC-J-9 AC-J-10 AC-J-11:`, `src-tauri/src/filesystem/mod.rs::fn keeps_crlf_on_roundtrip`
- [x] AC-J-10 保存時にUTF-8 BOMの有無を保持 — 根拠: `e2e-native/file-io.spec.ts::AC-J-3 AC-J-9 AC-J-10 AC-J-11:`, `src-tauri/src/filesystem/mod.rs::fn keeps_bom`
- [x] AC-J-11 保存時に本文を無条件で再整形しない — 根拠: `e2e-native/file-io.spec.ts::AC-J-3 AC-J-9 AC-J-10 AC-J-11:`
- [x] AC-J-12 Autosave delayが仕様値（U-008） — 根拠: `e2e/workspace-and-save.spec.ts::AC-J-12:`
- [x] AC-J-13 Autosaveの前後でカーソル位置が変わらない（U-008） — 根拠: `e2e/workspace-and-save.spec.ts::AC-J-13:`
- [x] AC-J-14 Autosaveの前後で選択範囲とスクロール位置が変わらない（U-008） — 根拠: `e2e/workspace-and-save.spec.ts::AC-J-14:`
- [x] AC-J-15 自分のsaveがExternal changeとして扱われない（U-028） — 根拠: `e2e-native/file-io.spec.ts::AC-J-15 AC-K-2:`, `src-tauri/src/watcher/mod.rs::fn ac_j_15_ac_k_1_reports_return_to_saved_content_after_external_edit`, `src-tauri/src/commands/document.rs::fn ac_j_15_ac_k_1_reports_return_to_saved_content_after_reading_external_edit`
- [x] AC-J-16 Window blur / Document切替 / App close前に即時save — 根拠: `e2e/workspace-and-save.spec.ts::AC-J-16: Window の blur`, `e2e/workspace-and-save.spec.ts::AC-J-16: 文書を切り替えると`, `src/features/shell/use-document-close.test.tsx::AC-J: 終了を許可する前に最新の本文を保存し`

---

## K. External change

- [x] AC-K-1 Clean fileの外部変更を検知 — 根拠: `e2e-native/file-io.spec.ts::AC-K-1 AC-K-2:`, `src-tauri/src/watcher/mod.rs::fn ac_j_15_ac_k_1_reports_return_to_saved_content_after_external_edit`, `src-tauri/src/commands/document.rs::fn ac_j_15_ac_k_1_reports_return_to_saved_content_after_reading_external_edit`
- [x] AC-K-2 Cleanならreload — 根拠: `e2e-native/file-io.spec.ts::AC-K-1 AC-K-2:`, `e2e-native/file-io.spec.ts::AC-J-15 AC-K-2:`, `e2e/external-reload.spec.ts::AC-K-2 AC-K-7:`
- [x] AC-K-3 Dirtyなら自動上書きしない — 根拠: `e2e-native/file-io.spec.ts::AC-K-3 AC-K-4:`, `src/services/document-service/document-service.test.ts::dirty で外部変更が来たら conflict になり、上書きしない`, `src/services/document-service/recovery.test.ts::AC-O-1 AC-K-3: 復元中の競合後に未通知の外部版`, `src/services/document-service/recovery.test.ts::AC-O-1 AC-K-3: 同じ外部版の重複通知`, `src-tauri/src/commands/document.rs::fn stale_revision_cannot_overwrite_a_second_external_change`, `src-tauri/src/filesystem/atomic.rs::fn ac_k_3_preserves_external_edit_during_sync`, `e2e-native/recovery.spec.ts::AC-O-1 AC-O-3 AC-K-3: v0.1.9`, `e2e-native/recovery.spec.ts::AC-O-1 AC-K-3: 古い控えから「自分の変更を残す」で原稿を保存し、退避した元の外部版を変更履歴から復元できる`, `e2e-native/recovery.spec.ts::AC-O-1 AC-K-3: backup_external_revision と保存は版不一致・許可範囲外のパスで拒否し原本を上書きしない`
- [x] AC-K-4 Conflict stateになる — 根拠: `e2e-native/file-io.spec.ts::AC-K-3 AC-K-4:`, `e2e/external-reload.spec.ts::AC-K-4 AC-K-7:`, `src/services/document-service/recovery.test.ts::AC-K-4: 通知済みの版へ戻ったら`
- [x] AC-K-5 External deleteを検知 — 根拠: `src/services/document-service/document-service.test.ts::外部削除で missing になり、内容を保持する`, `src/services/document-service/document-service.test.ts::AC-K: 外部削除後に追記しても自動保存や Ctrl+S で復活させない`, `src-tauri/src/filesystem/atomic.rs::fn ac_k_5_preserves_external_deletion_during_sync`, `src-tauri/src/commands/document.rs::fn external_deletion_during_history_write_is_not_recreated`
- [x] AC-K-6 Dirty contentのSave a copy導線 — 根拠: `src-tauri/src/commands/document.rs::fn copy_preserves_bom_and_crlf_and_never_replaces_the_source`, `src/features/shell/use-document-close.test.tsx::AC-J: 保存失敗時は、退避のキャンセル`
- [x] AC-K-7 外部変更の読み直し・「ディスクから再読込」の前後で、カーソル位置・選択範囲・スクロール位置を保つ。本文が短くなってはみ出す位置は文末へ丸める（ADR-033） — 根拠: `e2e/external-reload.spec.ts::AC-K-7: 選択範囲を保ち`, `e2e/external-reload.spec.ts::AC-K-7: 読み直しの前後で Editor のスクロール位置を保つ`, `e2e/external-reload.spec.ts::AC-K-7: 本文が短くなって`

---

## L. Desktop

- [ ] AC-L-1 OS Open dialog — 実機確認（OS のダイアログは WebView の外にあり CDP から操作できず、開くと前面に出てフォーカスを奪う）
- [ ] AC-L-2 Folder picker — 実機確認（OS のダイアログは WebView の外にあり CDP から操作できず、開くと前面に出てフォーカスを奪う）
- [ ] AC-L-3 Save As — 実機確認（OS のダイアログは WebView の外にあり CDP から操作できず、開くと前面に出てフォーカスを奪う）
- [x] AC-L-4 Markdown file drag/drop — 根拠: `src-tauri/src/launch.rs::fn drop_uses_the_first_path_that_opens`, `src-tauri/src/launch.rs::fn folders_become_workspaces`
- [x] AC-L-5 Context menu — 根拠: `e2e/archive-pin.spec.ts::AC-N-8 AC-N-9 AC-L-5:`
- [x] AC-L-6 Reveal in Explorer/Finder — 根拠: `e2e/file-operations.spec.ts::AC-L-6:`, `src-tauri/src/commands/system.rs::fn reveal_in_file_manager_rejects_paths_outside_workspace_scope`
- [x] AC-L-7 Keyboard shortcut — 根拠: `e2e/command-palette.spec.ts::AC-L-7: Ctrl+K で開き`, `e2e/view-modes.spec.ts::AC-D-6 AC-L-7:`, `src/features/shell/shortcuts.test.ts::Ctrl と組み合わせたキーを操作へ対応させる`
- [x] AC-L-8 Window close — 根拠: `src/features/shell/use-document-close.test.tsx::AC-J: 終了を許可する前に最新の本文を保存し`
- [x] AC-L-9 New Windowが仕様通り — 根拠: `e2e-native/new-window.spec.ts::AC-L-9 AC-L-16: ノート行の「新しいウィンドウで開く」`, `e2e-native/new-window.spec.ts::AC-L-9 AC-L-16: Workspace 履歴の「新しいウィンドウで開く」`
- [ ] AC-L-10 Tabsを追加しない — テストなし

### 外部から渡された対象（ADR-018）

アプリが起動し、いずれかのファイルを開いている状態から確認する。

- [x] AC-L-11 現在の Workspace 内の `.md` をエクスプローラーで開く → 同一Windowで開き、選択行がそのファイルへ移動する — 根拠: `e2e-native/external-open.spec.ts::AC-L-11 AC-L-15:`
- [x] AC-L-12 既知のどの Workspace にも属さない `.md` を開く → 同一Windowで開き、Recent に追加される — 根拠: `e2e-native/external-open.spec.ts::AC-L-12 AC-L-15:`
- [x] AC-L-13 Workspace 履歴にある別 Workspace の `.md` を開く → 同一Windowでその Workspace に切り替わった後に開く（Recent には追加されない） — 根拠: `e2e-native/external-open.spec.ts::AC-L-13 AC-L-15:`
- [x] AC-L-14 既に開いているファイルを開く → そのファイルを表示しているWindowが前面に表示される（U-021） — 根拠: `e2e-native/external-open.spec.ts::AC-L-14 AC-L-15:`（E2E は OS の前面化をせず、前面化を要求した Window を確かめる。OS が実際に前へ出すかは tao の set_focus に任せる。AUTO-110）
- [x] AC-L-15 いずれの場合もWindowが増えない — 根拠: `e2e-native/external-open.spec.ts::AC-L-11 AC-L-15:`, `e2e-native/external-open.spec.ts::AC-L-12 AC-L-15:`, `e2e-native/external-open.spec.ts::AC-L-13 AC-L-15:`, `e2e-native/external-open.spec.ts::AC-L-14 AC-L-15:`
- [x] AC-L-16 `Open in New Window` は従来どおりWindowを増やす — 根拠: `e2e-native/new-window.spec.ts::AC-L-9 AC-L-16: ノート行の「新しいウィンドウで開く」`, `e2e-native/new-window.spec.ts::AC-L-9 AC-L-16: Workspace 履歴の「新しいウィンドウで開く」`
- [x] AC-L-17 2つのWindowを開き、片方をfocusした状態で外部ファイルを開く → focusしていた側のWindowで開く — 根拠: `src-tauri/src/launch.rs::fn delivers_to_the_most_recently_focused_window`, `src-tauri/src/launch.rs::fn the_last_focused_window_wins_over_main`
- [x] AC-L-18 アプリが終了している状態から別 Workspace の `.md` をダブルクリックする → その Workspace が開いた状態で起動する — 根拠: `e2e-native/external-open.spec.ts::AC-L-18:`

---

## M. Accessibility

- [ ] AC-M-1 KeyboardだけでSidebar / Editor / TOC / Settingsを操作 — テストなし（目次だけ単体テストあり）
- [x] AC-M-2 Focus visible — 根拠: `e2e/appearance.spec.ts::AC-M-2:`
- [x] AC-M-3 Modal focus trap — 根拠: `e2e/settings.spec.ts::AC-M-3 AC-I-8:`, `src/features/settings/SettingsModal.test.tsx::AC-M-3 AC-I-8:`
- [ ] AC-M-4 Screen reader labels — テストなし
- [ ] AC-M-5 Reduced motion — テストなし
- [x] AC-M-6 Major errorを色だけで表現しない — 根拠: `e2e/appearance.spec.ts::AC-M-6:`
- [x] AC-M-7 Light / Darkの双方でContrast要求を満たす（U-019） — 根拠: `src/ui/tokens/palettes.test.ts::AC-H-6 AC-M-7: %s の全 8 配色で見本と画面が一致し、小さな文字も 4.5:1 以上を満たす`
- [ ] AC-M-8 TooltipがScreen readerから対象行に紐づいている — テストなし

---

## N. File operations

- [x] AC-N-1 明示操作からRenameできる — 根拠: `e2e/file-operations.spec.ts::AC-N-1:`, `e2e-native/file-io.spec.ts::AC-N-1 AC-N-2 AC-N-4 AC-N-5:`
- [x] AC-N-2 Rename時にOS禁止文字・Windows予約名・同名衝突をInline errorで示す — 根拠: `e2e/file-operations.spec.ts::AC-N-2 AC-N-5:`, `e2e-native/file-io.spec.ts::AC-N-1 AC-N-2 AC-N-4 AC-N-5:`, `src-tauri/src/filesystem/paths.rs::fn rejects_windows_reserved_names`, `src-tauri/src/filesystem/paths.rs::fn rejects_path_separators`
- [x] AC-N-3 Title UIの編集でファイルがRenameされる — 根拠: `e2e/workspace-and-save.spec.ts::AC-B-1 AC-N-3:`, `e2e-native/file-io.spec.ts::AC-N-3 AC-N-8:`
- [x] AC-N-4 Renameしても`frontmatter.title`は変わらない — 根拠: `e2e-native/file-io.spec.ts::AC-N-1 AC-N-2 AC-N-4 AC-N-5:`
- [x] AC-N-5 Renameの失敗時に元のファイル名へ戻る — 根拠: `e2e/file-operations.spec.ts::AC-N-2 AC-N-5:`, `e2e-native/file-io.spec.ts::AC-N-1 AC-N-2 AC-N-4 AC-N-5:`
- [x] AC-N-6 Duplicate — 根拠: `e2e/file-operations.spec.ts::AC-N-6:`, `src-tauri/src/commands/document.rs::fn duplicate_avoids_collision_keeps_original_and_preserves_bom_and_line_endings`
- [x] AC-N-7 Copy Path — 根拠: `e2e/file-operations.spec.ts::AC-N-7:`
- [x] AC-N-8 Archiveで対象がArchive区分へ移る（U-005） — 根拠: `e2e/archive-pin.spec.ts::AC-N-8 AC-N-9 AC-L-5:`, `e2e-native/file-io.spec.ts::AC-N-3 AC-N-8:`
- [x] AC-N-9 ArchiveをUndoできる（U-026） — 根拠: `e2e/archive-pin.spec.ts::AC-N-8 AC-N-9 AC-L-5:`
- [x] AC-N-10 Restoreできる — 根拠: `e2e/archive-pin.spec.ts::AC-N-10:`
- [ ] AC-N-11 MVPの通常UIにDeleteを置かない — テストなし

---

## O. Recovery / Persistence

- [x] AC-O-1 Crash後に未保存内容を復旧できる（U-014、ADR-035） — 根拠: `e2e-native/recovery.spec.ts::AC-O-1 AC-O-2: クラッシュ後に開くと`, `e2e-native/recovery.spec.ts::AC-O-1: クラッシュ後の復元を断ると`, `e2e/recovery.spec.ts::AC-O-1 AC-O-2: snapshot が残った文書を開くと`, `e2e/recovery.spec.ts::AC-O-1: 復元を断ると`, `src/services/document-service/recovery.test.ts::AC-O-1: 残っていた snapshot を開くと`, `src/services/document-service/recovery.test.ts::AC-O-1: ファイルの内容に戻しても本文は消さずに退避し`, `src-tauri/src/settings/mod.rs::fn discarded_recovery_snapshot_is_kept_aside_not_deleted`, `src-tauri/src/settings/mod.rs::fn reads_v019_recovery_without_rewriting_the_note`, `e2e-native/recovery.spec.ts::AC-O-1 AC-O-3 AC-K-3: v0.1.9`, `e2e-native/recovery.spec.ts::AC-O-1 AC-K-3: 古い控えから「自分の変更を残す」で原稿を保存し、退避した元の外部版を変更履歴から復元できる`, `e2e-native/recovery.spec.ts::AC-O-1 AC-K-3: backup_external_revision と保存は版不一致・許可範囲外のパスで拒否し原本を上書きしない`, `src/services/document-service/recovery.test.ts::AC-O-1: 保存競合の版照会中に通知が来ても`, `src/services/document-service/recovery.test.ts::AC-O-1: 保存競合の版照会が退避中に`, `src/services/document-service/recovery.test.ts::AC-O-1: 保存競合の版照会中に自分の変更を残したら`, `src/services/document-service/recovery.test.ts::AC-O-1: 保存前の snapshot 確認中に競合`, `src/services/document-service/recovery.test.ts::AC-O-1: 復元確認中の終了時に snapshot 書込中の IME`, `src/services/document-service/recovery.test.ts::AC-O-1: 退避中の終了要求を捨てずに退避後に閉じ、破棄後の復元候補を再作成しない`, `src/services/document-service/recovery.test.ts::AC-O-1: 元にした版から原本が変わっていなければ`, `src/services/document-service/recovery.test.ts::AC-O-1: 落ちている間に外で原本が変わったら`, `src/services/document-service/recovery.test.ts::AC-O-1: 古い控えの Ctrl+S は古い控えだと分かる競合にし`, `src/services/document-service/recovery.test.ts::AC-O-1: 古い控えで「自分の変更を残す」を選んでも`, `src/services/document-service/recovery.test.ts::AC-O-1 AC-K-3: 退避後に再競合したら再選択した外部版も退避する`, `src/services/document-service/recovery.test.ts::AC-O-1: 外部版の退避中に停止しても原稿と基準版を復元できる`, `src/services/document-service/recovery.test.ts::AC-O-1: 退避後に控えの更新と原本保存の両方が失敗しても原稿を失わない`, `src/services/document-service/recovery.test.ts::AC-O-1: 古い控えの確認中に改名しても新パスの外部版を退避する`, `src-tauri/src/settings/mod.rs::fn external_backup_preserves_live_snapshot_and_checks_revision`, `src/services/document-service/recovery.test.ts::AC-O-1: 古い控えの確認中に、開いたときと同じ版の通知`, `src/services/document-service/recovery.test.ts::AC-O-1: 版情報の無い v0.1.9 の控えでも`
- [x] AC-O-2 正常save後にrecovery snapshotが残らない — 根拠: `src/services/document-service/recovery.test.ts::AC-O-2: 正常に保存したら`, `src/services/document-service/recovery.test.ts::AC-O-1 AC-O-2: 復元を選ぶと`, `e2e-native/recovery.spec.ts::AC-O-1 AC-O-2: クラッシュ後に開くと`, `src-tauri/src/settings/mod.rs::fn cleared_recovery_snapshot_is_gone`, `src/services/document-service/recovery.test.ts::AC-O-2: 保存前に始まった`, `src/services/document-service/recovery.test.ts::AC-O-2: 旧版の snapshot で再起動後の Ctrl+S`, `src/services/document-service/recovery.test.ts::AC-O-2: 旧版の snapshot を更新できなくても原本への保存は止めず`, `src/services/document-service/recovery.test.ts::AC-O-2: 旧版の snapshot を更新できず`, `src-tauri/src/settings/mod.rs::fn failed_recovery_clear_is_reported`
- [x] AC-O-3 Settings / Theme / 最終選択ファイルが再起動後も保持される — 根拠: `src-tauri/src/settings/mod.rs::fn ac_o_3_ac_h_11_round_trips_settings_theme_palette_and_last_opened`, `src/services/settings-service/theme.test.ts::AC-H-11 AC-O-3: Theme・配色・設定が保存後の再起動で復元される`, `src/app/App.test.tsx::AC-O-3 AC-H-11: 再起動時に保存済みの設定・Theme・最終選択ファイルを復元する`, `e2e-native/recovery.spec.ts::AC-O-1 AC-O-3 AC-K-3: v0.1.9`
- [x] AC-O-4 `.quiet/workspace.json` が壊れてもMarkdown本文を失わない — 根拠: `src-tauri/src/settings/mod.rs::fn ac_o_4_corrupt_empty_and_unknown_version_workspace_json_fall_back_to_defaults_without_touching_markdown`
- [x] AC-O-5 Workspace metadataにversionがある — 根拠: `src-tauri/src/settings/mod.rs::fn ac_o_5_saved_workspace_json_contains_version`

---

## P. UI詳細の確定待ち

判断は済んでいる（`product/open-decisions.md` は30/30回答済み）。
次は画面の細部を描いた時点でACへ落とす。

- Conflict / Save error / External delete banner の文言とボタン配置（U-022で配置は確定）
- Inline find bar の各コントロール（U-025で位置は確定）
- Toast の文言（U-026で位置・時間は確定）
- Empty states（`ui/ui-spec.md` §14 は[DRAFT]のまま）

---

## Q. 集中して書く（ADR-034）

- [x] AC-Q-1 フォーカスモード・タイプライターモード・集中表示は既定で off。ふだんの画面に切り替えのボタンが無い — 根拠: `e2e/focus-modes.spec.ts::AC-Q-1:`, `src/services/settings-service/theme.test.ts::3 つとも既定は off`
- [x] AC-Q-2 コマンドパレットと設定（エディタ › 集中して書く）から、3 つを個別に切り替えられる — 根拠: `e2e/focus-modes.spec.ts::AC-Q-2 AC-Q-4 AC-Q-14:`, `e2e/focus-modes.spec.ts::AC-Q-2: 設定`
- [x] AC-Q-3 F8 / F9 / Ctrl+Shift+. で切り替えられ、Toast を出さずに静かな変化（Read モードや Write / Split のタイプライターモードなど、すぐに本文が変わらないときは Status bar 端の約 2 秒表示）と支援技術向け通知で返る（ADR-036） — 根拠: `e2e/focus-modes.spec.ts::AC-Q-3:`, `src/features/shell/shortcuts.test.ts::F8 / F9 / Ctrl+Shift+. を切り替えへ対応させる`
- [x] AC-Q-4 フォーカスモードでは、カーソルのある段落（ブロック）以外の行が `--text-subtle` で表示され、カーソルを移すと追従する — 根拠: `e2e/focus-modes.spec.ts::AC-Q-2 AC-Q-4 AC-Q-14:`, `src/domain/document/focus-mode.test.ts::カーソルのある段落は複数行でも`, `src/features/editor/focus-typewriter.test.ts::カーソルの段落以外を薄め`
- [x] AC-Q-5 薄めた文字は全配色の Light / Dark で背景に対して 4.5:1 以上あり、本文より薄い（本文とのコントラスト比が 1.4 倍以上） — 根拠: `src/ui/tokens/palettes.test.ts::フォーカスモードの薄めた文字が読めて`
- [x] AC-Q-6 選択範囲と Find bar の検索ヒットの行は薄めない — 根拠: `e2e/focus-modes.spec.ts::AC-Q-6:`, `src/domain/document/focus-mode.test.ts::選択範囲が段落をまたぐと`
- [x] AC-Q-7 タイプライターモードでは、キーボードでの入力・移動のたびにカーソル行が編集ペインの縦中央付近に来る。クリックでは動かない — 根拠: `e2e/focus-modes.spec.ts::AC-Q-7:`, `src/features/editor/focus-typewriter.test.ts::キーボードの入力と移動では寄せ`
- [x] AC-Q-8 IME の変換中はスクロールも薄める範囲も変えず、変換中の文字が消えない。確定のあとに 1 回反映し、変換の取り消し・文書の切り替えのあとには反映しない — 根拠: `e2e/focus-modes.spec.ts::AC-Q-8:`, `src/features/editor/focus-typewriter.test.ts::IME の変換中は薄める範囲を作り直さず`, `src/features/editor/focus-typewriter.test.ts::変換を取り消した`, `src/features/editor/focus-typewriter.test.ts::寄せる予約を捨てる` （本物の Microsoft IME での確認は実機で行う。ADR-034）
- [x] AC-Q-9 IME の変換中の F8 / F9 はアプリが処理せず、preventDefault もしない — 根拠: `src/features/shell/shortcuts.test.ts::の F8 / F9 は一切拾わない` （本物の Microsoft IME で入力モードが変わることは実機で確認する）
- [x] AC-Q-10 集中表示ではサイドバー（レールも）とステータスバーが隠れ、トップバーは残る — 根拠: `e2e/focus-modes.spec.ts::AC-Q-10:`
- [x] AC-Q-11 集中表示中の Ctrl+B は集中表示を解き、折りたたんでいてもサイドバーを一覧まで開いて保存する。それ以外の解除では元の開閉状態に戻る — 根拠: `e2e/focus-modes.spec.ts::AC-Q-11:`, `src/features/shell/focus-toggles.test.ts::集中表示中は集中表示を解き`
- [x] AC-Q-12 Split の編集ペインでもフォーカス・タイプライターが効き、Preview は薄めない。Read では効かない — 根拠: `e2e/focus-modes.spec.ts::AC-Q-12:`
- [x] AC-Q-13 3 つの設定は再起動後も保たれる — 根拠: `src/services/settings-service/theme.test.ts::切り替えた値は次回起動時にも復元される`, `e2e-native/file-io.spec.ts::AC-Q-13 AC-Q-14:`
- [x] AC-Q-14 どの切り替えでも文書の内容は変わらない（Dirty にならず、ファイルも変わらない） — 根拠: `e2e/focus-modes.spec.ts::AC-Q-2 AC-Q-4 AC-Q-14:`, `e2e-native/file-io.spec.ts::AC-Q-13 AC-Q-14:`, `src/features/editor/focus-typewriter.test.ts::文書は変えない`

---

## R. 静かさ（IDEA-005）

v0.3.0 以降の機能追加で、静かさが崩れていないことを確かめる基準。機能ごとの節（S・T など）とは別に、版ごとに全体へかける。
「ふだんの画面」は、Write モード・clean・問題なし・Popover / Palette / Find bar を閉じた状態をいう。

- [x] AC-R-1 ふだんの画面に常に見えている操作要素（ボタン・入力・リンク）とその並びが、許可した一覧と一致する。新しい常設 UI を足すには一覧の更新（ADR か IMPLEMENTATION-DECISIONS の行）が要る。この照合は v0.3.0 の本番の入口（PR5・PR6）より先に入れる — 根拠: `e2e/quietness.spec.ts::AC-R-1:`, `e2e/quietness.spec.ts::AC-R-1 AC-R-2: aria-hidden の中のボタン`, `src/app/quietness-guard.test.tsx::AC-R-1:`, `src/app/quietness-guard.test.tsx::AC-R-1: aria-hidden の中・クリックのハンドラだけ`, `src/app/quietness-guard.test.tsx::AC-R-1 AC-R-2: 許可一覧の全項目が実在する`
- [x] AC-R-2 設定項目の一覧が、許可した一覧と一致する。v0.3.0 で増える設定項目は 0 — 根拠: `e2e/quietness.spec.ts::AC-R-2:`, `e2e/quietness.spec.ts::AC-R-1 AC-R-2: aria-hidden の中のボタン`, `src/app/quietness-guard.test.tsx::AC-R-2:`
- [x] AC-R-3 v0.3.0 の機能（変更履歴・競合の差分）は、ふだんの画面に何も出さない。版を残す・掃除する・履歴を書けないときも、Toast・banner・点・Status bar の表示が出ない — 根拠: `e2e/quietness.spec.ts::AC-R-3: 版があるとき・版を残せないとき`, `e2e/quietness.spec.ts::AC-R-3: 履歴の印`, `e2e-native/file-io.spec.ts::AC-R-3: 版を残す・起動時に古い版を掃除する`
- [x] AC-R-4 v0.3.0 の機能の入口は Command Palette・Context Menu・既存の Inline banner の中だけにある（AGENTS.md §4 の 1〜3） — 根拠: `e2e/quietness.spec.ts::AC-R-4: 変更履歴と差分の入口は`, `src/app/quietness-guard.test.tsx::AC-R-4: 「変更履歴…」「差分を見る」を出すソースは`, `src/app/conflict-compare.test.tsx::AC-T-1: 競合の banner の先頭に`, `src/app/history.test.tsx::AC-S-7: 「変更履歴…」は`
- [x] AC-R-5 比べる画面を閉じると、開く前と同じ画面（モード・Sidebar の開閉・スクロール位置・カーソル位置）に戻る — 根拠: `e2e/compare-view.spec.ts::AC-R-5:`, `src/features/compare/CompareView.test.tsx::AC-R-5:`
- [x] AC-R-6 `知らせるだけ` の結果（版に戻した・競合を解決した）を Toast で出さず、`.sr-only` の `role="status"` で支援技術にだけ伝える（ADR-036 §2.1 / §2.3） — 根拠: `src/app/conflict-compare.test.tsx::AC-T-4 AC-T-5 AC-R-6:`, `src/app/history.test.tsx::AC-S-5 AC-S-9 AC-R-6:`
- [x] AC-R-7 v0.3.0 で足す色（差分の背景）は全配色の Light / Dark で、その上の文字が 4.5:1 以上あり、Accent を大面積に使わない — 根拠: `src/ui/tokens/palettes.test.ts::AC-R-7:`
- [x] AC-R-8 v0.3.0 で足す動き（比べる画面の出入りなど）は `prefers-reduced-motion` で止まり、全画面のフェードを使わない — 根拠: `e2e/compare-view.spec.ts::AC-R-8:`

---

## S. 変更履歴（ADR-037）

- [x] AC-S-1 保存に成功したとき、その文書の最新の版から 10 分以上たっていれば版を残す。10 分未満なら残さない。最新の版と同じ内容なら残さない — 根拠: `src-tauri/src/history/mod.rs::fn ac_s_1_save_versions_are_spaced_by_ten_minutes_and_never_duplicated`, `src-tauri/src/commands/document.rs::fn ac_s_1_saved_content_is_kept_every_ten_minutes`
- [x] AC-S-2 Quiet が原本を上書きする直前に、ディスクの内容が Quiet 自身の書いたものでなければ（開いたときの内容・外で変更された内容）、間隔に関係なく版として残す — 根拠: `src-tauri/src/history/mod.rs::fn ac_s_2_before_overwrite_names_open_and_external`, `src-tauri/src/commands/document.rs::fn ac_s_2_overwriting_opened_and_external_content_keeps_it_first`
- [x] AC-S-3 文書の切り替え・閉じる・終了・Rename・Archive の前に、最後に保存した内容が最新の版と違えば版を残す — 根拠: `src-tauri/src/commands/mod.rs::fn ac_s_3_leaving_a_document_keeps_its_last_save`, `src-tauri/src/history/mod.rs::fn ac_s_3_leave_keeps_only_what_quiet_last_saved`, `src-tauri/src/commands/document.rs::fn ac_s_13_rename_keeps_last_save_and_moves_history`, `src-tauri/src/commands/document.rs::fn ac_s_3_archive_keeps_last_save_under_the_same_key`
- [x] AC-S-4 版は App Data の `history/` にだけ置き、Workspace（原本のフォルダと `.quiet/`）にはファイルを足さない — 根拠: `src-tauri/src/commands/document.rs::fn ac_s_2_overwriting_opened_and_external_content_keeps_it_first`
- [x] AC-S-5 版はディスクのバイト列のまま残し、戻したあとに保存した原本は BOM と改行コードが版と同じ。CRLF と LF が混ざった版は全体を戻せず（「この版に戻す」が無効で、理由が見出しに出る。選べるかたまりがあるときだけ部分を案内する。今の内容が変わって比べ直したときも理由を併記する）、かたまりを選んで戻したときは今の BOM と改行コードのまま保存される — 根拠: `src/app/history.test.tsx::AC-S-5: 改行コードの混ざり方だけが違う版では`, `src/app/history.test.tsx::AC-S-5: 混ざった版を開いたまま`, `src/app/history.test.tsx::AC-S-5 AC-S-9 AC-R-6:`, `src/app/history.test.tsx::AC-S-5: CRLF と LF が混ざった版は`, `src/app/history.test.tsx::AC-S-5: ブラウザ版でも`, `src-tauri/src/commands/history.rs::fn ac_s_5_reading_a_version_returns_its_bom_and_line_ending`, `src-tauri/src/commands/history.rs::fn ac_s_5_a_version_with_mixed_line_endings_is_marked`
- [x] AC-S-6 30 日・1 文書 100 版・全体 200 MB・1 版 10 MB の上限と、24 時間より古い版の 1 日 1 版への間引きを守る。`external` と `restore` の版は、最新の版と同じ内容（重複）でも書き、間引かない。再現条件: 外のツールが原本を最新の `save` 版と同じ内容に戻す →「自分の変更を残す」→ その日のうちに保存を続ける → 24 時間後の間引きのあとも、外部の版が `external` として一覧にある。掃除で原本と `recovery/` に触れない — 根拠: `src-tauri/src/history/mod.rs::fn ac_s_6_external_and_restore_are_kept_even_when_duplicate`, `src-tauri/src/history/mod.rs::fn ac_s_6_oversized_version_is_not_kept`, `src-tauri/src/history/mod.rs::fn ac_s_6_versions_older_than_thirty_days_before_the_latest_are_removed`, `src-tauri/src/history/mod.rs::fn ac_s_6_old_versions_are_thinned_to_one_per_day_except_external_and_restore`, `src-tauri/src/history/mod.rs::fn ac_s_6_each_document_keeps_at_most_the_newest_hundred`, `src-tauri/src/history/mod.rs::fn ac_s_6_total_size_cap_removes_the_oldest_across_documents`, `src-tauri/src/history/mod.rs::fn ac_s_6_prune_all_touches_only_history_and_drops_stale_orphans`
- [x] AC-S-7 Command Palette と Sidebar の行の Context Menu の「変更履歴…」から、版の一覧（いつ・きっかけ・字数の差）を新しい順に開ける。`recovery/discarded/` の退避も「保存されなかった変更（破棄）」として並ぶ — 根拠: `e2e/history.spec.ts::AC-S-7 AC-S-8 AC-S-9:`, `e2e/history.spec.ts::AC-S-7: Sidebar の行の Context Menu`, `src/app/history.test.tsx::AC-S-7 AC-T-7:`, `src/app/history.test.tsx::AC-S-7: 「変更履歴…」は`, `src/app/history.test.tsx::AC-S-7: 自動保存オフで Sidebar の今開いている行`, `src/app/history-lazy.test.tsx::AC-S-7: 初めて開く読み込みの間に`, `src/app/history.test.tsx::AC-S-7: 一覧を開いているあいだに外で変わったら`, `src/app/history.test.tsx::AC-S-7: 保存済みの内容がバイト数で`, `src-tauri/src/commands/history.rs::fn ac_s_7_versions_and_discarded_bodies_are_listed_newest_first`
- [x] AC-S-8 一覧で選んだ版を、Editor の場所で今の内容と比べられる。比べる画面は読み取り専用で、文字を選んでコピーできる — 根拠: `e2e/history.spec.ts::AC-S-7 AC-S-8 AC-S-9:`, `src/app/history.test.tsx::AC-S-8:`
- [x] AC-S-9 「この版に戻す」を選ぶまで原本は変わらない。選ぶと今の内容を `restore` の版として残してから、版の本文を Editor に 1 回の変更として入れ、通常の autosave で保存する。`Ctrl+Z` で戻す前の本文に戻る。今の内容を残せなければ戻さず、原本も Editor も変わらない。全体を戻すときは文書の BOM の有無と改行コードも版の値に替え、版と今の内容が BOM・改行コードだけ違う（本文が同じ）ときも dirty になって保存され、原本が版のバイト列どおりになる（CRLF と LF が混ざった版は全体を戻さない。AC-S-5）。戻したあとにメタデータで Front Matter を替えて保存しても、本文での `Ctrl+Z` / `Ctrl+Y` はその変更を 1 回ずつ戻し、後の変更を消さない（「Metadata を追加」での新設と、BOM・改行コードだけを戻したあとも同じ） — 根拠: `src/app/history.test.tsx::AC-S-9: 「Metadata を追加」で新設したあとの変更も`, `src/app/conflict-compare.test.tsx::AC-T-5 AC-S-9:`, `src/app/history.test.tsx::AC-S-9: 戻したあとに足したメタデータは`, `e2e/history.spec.ts::AC-S-7 AC-S-8 AC-S-9:`, `src/app/history.test.tsx::AC-S-5 AC-S-9 AC-R-6:`, `src/app/history.test.tsx::AC-S-9: 文字が同じで`, `src/app/history.test.tsx::AC-S-9 AC-S-12:`, `src/app/history.test.tsx::AC-S-9: 今の内容を残しているあいだに閉じたら`, `src/app/history.test.tsx::AC-S-9: 今の内容を残しているあいだに外で変わったら`, `src/app/history.test.tsx::AC-S-9: Front Matter を戻したあとの Undo / Redo`, `src/app/history.test.tsx::AC-S-9: 比べる画面が`, `src/app/history.test.tsx::AC-S-9: 比べる画面の計算が終わるまでは`, `src-tauri/src/commands/history.rs::fn ac_s_9_restore_keeps_the_current_content_even_when_duplicate`, `src-tauri/src/commands/history.rs::fn ac_s_9_restore_fails_when_the_current_content_cannot_be_kept`
- [x] AC-S-10 比べる画面で、かたまりごとに「この部分を戻す」を選べ、結果は AC-S-9 と同じ流れ（今の内容を先に残し、残せなければ戻さない）で保存される — 根拠: `src/app/history.test.tsx::AC-S-10:`
- [x] AC-S-11 `conflict` / `missing` / `recovered` / `save_error` の間は「戻す」が無効で、理由が見出しに出る。dirty の間に戻すときは先に保存し、保存に失敗したら戻さない — 根拠: `src/app/history.test.tsx::AC-S-11:`
- [x] AC-S-12 版を書けない・読めないときも、原本の保存は止まらず、ほかの版と原本に触れない。失敗は一覧の先頭にだけ出る（例外: 戻す前の退避の失敗は AC-S-9 のとおり戻さない） — 根拠: `src/app/history.test.tsx::AC-S-12:`, `src/app/history.test.tsx::AC-S-9 AC-S-12:`, `src-tauri/src/commands/history.rs::fn ac_s_12_unreadable_versions_are_left_out_and_ids_cannot_leave_the_document`
- [x] AC-S-13 Quiet の中で Rename・Archive した文書の履歴は、新しいパスで開ける。付け替えに失敗しても旧い履歴は消えない — 根拠: `src-tauri/src/history/mod.rs::fn ac_s_13_relocate_moves_versions_to_the_new_key`, `src-tauri/src/history/mod.rs::fn ac_s_13_failed_relocate_keeps_the_old_history`, `src-tauri/src/commands/document.rs::fn ac_s_13_rename_keeps_last_save_and_moves_history`
- [x] AC-S-14 recovery snapshot の挙動（4 秒の snapshot、正常 save で消す、断っても退避する。ADR-035）は変わらず、snapshot は版にならない — 根拠: `src-tauri/src/commands/document.rs::fn ac_s_2_overwriting_opened_and_external_content_keeps_it_first`

---

## T. 競合時の差分表示（ADR-038）

- [x] AC-T-1 競合の Inline banner の先頭に「差分を見る」があり、Command Palette にも競合の間だけ「差分を見る」が出る。`missing` / `save_error` の banner には無い — 根拠: `src/app/conflict-compare.test.tsx::AC-T-1: 競合の banner の先頭に`, `src/app/conflict-compare.test.tsx::AC-T-1: missing の banner`
- [x] AC-T-2 差分は、自分の版を基準にした 1 列で、行のかたまりごとに示し、変わった行の中は文字単位で強調する。日本語の 1 文字の違いも示す — 根拠: `src/domain/document/conflict-diff.test.ts::AC-T-2:`, `src/features/compare/CompareView.test.tsx::AC-T-2 AC-T-3:`
- [x] AC-T-3 違いは背景色に加えて色に頼らない印（`+` / `−` やラベル）でも示す。違いの無い長い範囲は前後 3 行を残して折りたたむ — 根拠: `src/features/compare/CompareView.test.tsx::AC-T-2 AC-T-3:`, `src/features/compare/CompareView.test.tsx::AC-T-3: 違いの無い長い範囲`
- [x] AC-T-4 開いた直後はすべてのかたまりが「自分」。かたまりごとに「自分 / 外部」を、ボタンとキーボード（`Alt+↑` / `Alt+↓`、`Enter`）で切り替えられる。「すべて自分の版」「すべて外部の版」もある — 根拠: `src/app/conflict-compare.test.tsx::AC-T-4 AC-T-5 AC-R-6:`, `src/domain/document/compare-view.test.ts::どの選び方でも assembleResult と同じ本文になる`
- [x] AC-T-5 「この内容で決める」を押すまで原本は変わらない。部分的な取り込みでは、自分の本文を `discarded/` へ退避し、保存 command が外部の版 B を履歴に `external` として記録してから同じ command の中で結果を原本に書き（`expected_revision = B`）、それが成功してから結果を Editor に入れる。退避・記録・書き込みのどれかが失敗したら原本も Editor も変えず競合のまま — 根拠: `src/services/document-service/document-service.test.ts::AC-T-5: 部分的な取り込みは`, `src/services/document-service/document-service.test.ts::AC-T-5: %s に失敗したら`, `src/app/conflict-compare.test.tsx::AC-T-4 AC-T-5 AC-R-6:`
- [x] AC-T-6 「自分の変更を残す」では、上書きの直前に外部の版を履歴に残す。記録と上書きは同じ保存 command の中で行う。残せなければ上書きせず競合のままにし、その理由と「差分を見る」「もう一度試す」「ディスクから再読込」「コピーを保存…」を banner に出す。控えなしで上書きする操作は無い。外部の版が 10 MB を超えるときは「もう一度試す」を出さず、再試行も失敗するときも競合のまま — 根拠: `src-tauri/src/commands/document.rs::fn ac_t_6_external_not_kept_does_not_overwrite`, `src-tauri/src/commands/document.rs::fn ac_t_6_external_too_large_does_not_overwrite`, `src/services/document-service/document-service.test.ts::AC-T-6:`, `src/app/App.test.tsx::AC-T-6:`, `src/services/document-service/document-service.test.ts::AC-T-6: すべて自分の版は`
- [x] AC-T-7 「外部の版にする」（「ディスクから再読込」・比べる画面の「すべて外部の版」）は再読み込みだけで行い、原本を書かない。読み直す前に自分の本文を `recovery/discarded/` へ退避し、退避に失敗したら読み直さない。退避した本文は変更履歴の一覧から取り出せる（`discarded/` は全文書で最新 50 件まで。ADR-035）。比べる画面の「すべて外部の版」で読んだ内容が B でなければ Editor に入れず、AC-T-8 と同じく作り直して選び直させる — 根拠: `src/services/document-service/document-service.test.ts::AC-T-7: すべて外部の版は`, `src/services/document-service/document-service.test.ts::AC-T-8: 比べている間に C が届いたら`, `src/app/history.test.tsx::AC-S-7 AC-T-7:`, `e2e/history.spec.ts::AC-T-14 AC-T-7: 競合を「`, `e2e-native/file-io.spec.ts::AC-T-14 AC-T-7: 競合を「`
- [x] AC-T-8 比べ始めたときの外部の版（B）を固定し、決めるときは B に対してだけ書く。再現条件: dirty の文書で外部変更 B → 「差分を見る」→ 比べている間に外部変更 C → 「この内容で決める」（または「すべて自分の版」「すべて外部の版」）。このとき C を上書きせず、差分を C で作り直して「もう一度選んでください」と出す。退避の書き込み中にディスクが変わった場合も同じ — 根拠: `src-tauri/src/commands/document.rs::fn ac_t_8_keep_mine_writes_only_against_b`, `src/services/document-service/document-service.test.ts::AC-T-8: 比べている間に C が届いたら`, `src/services/document-service/document-service.test.ts::AC-T-8: 通知の届かない C がディスクにあっても`, `src/services/document-service/document-service.test.ts::AC-T-8: 退避の書き込み中にディスクが変わったら`, `src/app/conflict-compare.test.tsx::AC-T-8: 比べている間に C が届いたら`
- [x] AC-T-9 「閉じる」は何も決めずに Editor に戻り、競合の banner は残り、autosave は止まったまま — 根拠: `src/app/conflict-compare.test.tsx::AC-T-9:`
- [ ] AC-T-10 IME の変換中は比べる画面を開かず、変換中・確定直後の文字を失わない。確定か取り消しのあと、同期した本文で開く — 実機確認（変換中は compositionend を待ってから同期して開く: `src/features/compare/ConflictCompare.tsx` の openConflictDiff。自動テストは `src/app/conflict-compare.test.tsx::AC-T-10:`）
- [x] AC-T-11 比べる画面を開くとき、4 秒の周期を待たずに recovery snapshot をすぐ書く。比べている間も未保存の自分の本文は recovery snapshot に書かれ、比べる画面を開いた直後・途中で落ちても次に開くと復元の確認に出る。開き始めてから閉じるまで Editor は読み取り専用で、外部の版の読み込みが返らなくても、閉じる・移動するはでき、10 秒であきらめて理由を出す — 根拠: `src/services/document-service/document-service.test.ts::AC-T-11:`, `src/app/conflict-compare.test.tsx::AC-T-11:`, `src/app/conflict-compare.test.tsx::AC-T-4 AC-T-5 AC-R-6:`
- [x] AC-T-12 比べる画面を開いたままの終了・切り替えでは、競合と同じ終了確認が出て、確認なしに閉じない — 根拠: `src/app/conflict-compare.test.tsx::AC-T-12:`
- [ ] AC-T-13 5 MB の文書でも差分の計算で UI が固まらない（粗い差分を先に出してよい。自動検査は Worker での計算と、結果を受け取る前に閉じられることまで。UI が固まらないこと自体は検査していない。G-005） — 未実装
- [x] AC-T-14 競合の解消で残した本文を、変更履歴の一覧から通しで取り出せる。「ディスクから再読込」で `discarded/` へ退避した自分の本文と、「自分の変更を残す」で `external` に残した外部の版の両方が、AC-S-7 の一覧に並び、AC-S-8 で比べられる（競合の差分と履歴の一覧の結合。v0.3.0 の仕上げで確かめる） — 根拠: `e2e/history.spec.ts::AC-T-14 AC-T-7: 競合を「`, `e2e-native/file-io.spec.ts::AC-T-14 AC-T-7: 競合を「`
