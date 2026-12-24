# 起動時の Entry JS を増やさない遅延読み込みの規則（G-010）

- 最終確認日: 2026-12-24

## 要点

- **Entry JS（上限 110 kB、G-010）に置くのは「最初の描画」と「最初の入力」に要るものだけ。** シェル・エディタ・サイドバー（レールと展開時の行）・ステータスバー・保存の経路が対象。それ以外は遅延読み込みにする。
- **遅延読み込みにするもの:** 押して初めて出る画面（ダイアログ・メニュー・ポップオーバー・パレット・検索）、特定のモードでしか動かないもの（Split の scroll 同期）、メニューで選んだ後に走る操作と、新規作成・ファイルやフォルダを選んで開く操作（`src/app/sidebar-actions.ts`・`src/app/deferred-editing.ts`）、それらだけが使う文言とアイコン（`src/ui/components/deferred-icons.tsx`）。
- **遅延読み込みにしないもの:** データ消失リスクの通知と、その操作（`ProblemBanner`・`problemActions`・終了時の `CloseDialog`・保存と競合の経路）。読み込みに失敗したら書いた文章を守れない（開発原則 (c)）。迷ったら Entry に置く。
- **3 つの書き方を使い分ける。**
  1. 画面で、最初の描画が一瞬遅れてよい: `React.lazy` + `Suspense`（例: Preview、Metadata、右クリックメニュー、SyncScroll）。
  2. 画面で、入力欄やキーボードのフォーカスを持つ: `preloadable()`（`src/ui/preloadable.tsx`）で包み、`preloadWhenIdle()` で起動して手が空いたら先読みする（コマンドパレット・FindBar・Search All・設定・表ダイアログ・その他メニュー・編集方式の選択・Workspace の切り替え・最近のファイル）。Tooltip の吹き出しはホバーで待ち始めたときに `preload()` する（350ms の待ちで読み終わる）。
  3. 操作（関数）: `const loadX = () => import("./x")` を用意し、呼ぶときに `loadX().then(...).catch(...)`。メニューを開く時点で先読みしておく（`loadSidebarContextMenus` が `loadSidebarActions` も読む）。
- 測り方: `npm run build && npm run check:bundle`。中身の内訳は、`dist/assets/index-*.js.map` の `mappings` を読み、生成コードの長さを `sources` ごとに足すと「どのファイルが何 kB か」が出る（#95 ではこれで App.tsx・Sidebar・icons の内訳を出した）。

## ハマりどころ

- **`React.lazy` は、モジュールを読み終えていても初回の描画で一度 Suspense に落ちる。** 開くキー（Ctrl+K など）の直後に打った文字や IME の変換が、入力欄がフォーカスを取る前に本文へ入る。`preloadable` は先読み済みなら Suspense を通さず同じ描画で出す。`src/ui/preloadable.test.tsx` の「先読み済みなら、開いたのと同じ描画で…」は、`React.lazy` だけに戻すと落ちる。
- **`preloadable` で「読み込み済みか」をマウントの後に切り替えると作り直しになる。** 入力中の状態が消えるので、マウント時に決めて固定している（`useState(() => loaded)`）。
- **Rolldown は、起動時と遅延チャンクの両方が使う app のモジュール（`errors.ts`・`native-bridge`・`recents` など）を entry から別チャンクへ出し、modulepreload にすることがある。** entry script だけを測ると起動時のコードが減っていないのに数字が下がる。G-010 の Entry JS は vendor 以外の modulepreload も足して測る（`scripts/check-bundle-size.mjs::isVendorChunk`）。`experimental.chunkOptimization` を切ると、かえって多くのモジュールが別チャンクへ出る。
- **モジュール単位でしか分かれない。** `icons.tsx` のように 1 ファイルに並べたものは、遅延画面だけが使うものも Entry に残る。遅延画面専用のものは別ファイルに置く。
- **通知の静的検査（G-003）は場所を見る。** `direct_response_exception` は許可した関数（`notifyPdfDone`・`showReadingTime`）の中だけ、`legacy_info_only` は `scripts/notification-exceptions.json` のファイル名と 1 対 1、`actions` の無い `action_required` は `catch` 節か `.catch(...)` の引数の中だけ。Toast を別モジュールへ移したら、許可一覧と台帳の `file` も直す。`.then(成功, 失敗)` の第 2 引数は失敗経路と認められない。`.catch(...)` で書く。
- **単体テストは遅延読み込みを待つ。** `act(() => vi.waitFor(...))` は act が React の描き直しを止めたまま待つので終わらない。`await act(async () => { await import("./X"); })` か `await act(() => Component.preload())` で読み込みを済ませてから確かめる（`TopBar.test.tsx`・`Sidebar.test.tsx`）。
- **E2E で「先読みが済んだ」を待つときは、固定時間でなく User Timing の mark を待つ。** `preloadWhenIdle(..., "app")` は全部読み終えると `quiet:preloaded:app` を残す（`e2e/command-palette.spec.ts`）。resource timing だけを見ると、モジュールの評価前に進んで並列実行でまれに落ちる。
- **ローカルで通ったのに、master を取り込むと超える** → 並行する PR が同じ予算を少しずつ使っている（#84 は 110.40 → 109.70 kB、#87 は 109.66 kB、#93 は 109.99 kB と、上限ぎりぎりが続いた）。
  取り込んだあとに `check:bundle` をやり直し、PR 本文の数字を実測値に直す。遅延読み込みで減らせないデータ保全の修正などで正当に超えたときは、
  理由と実測値を PR に書いて上限を上げる（#89 で 110 → 112 kB。#95 で 98.6 kB に減らして 110 kB に戻した）。黙って上げない。
- **遅延画面だけが使う command の wrapper も、`native-bridge/index.ts` に足すと Entry に入る。** `index.ts` は保存の経路が使うので Entry に残る。遅延画面専用の command は `native-bridge/history.ts` のように別ファイルに置き、`index.ts` の `invoke` を使う（#124 は 110.16 → 110.01 kB。あわせて薄い wrapper メソッドを足さず既存のメソッドを公開して 109.95 kB）。テストの `vi.spyOn` も新しいモジュールを相手にする。
- **遅延画面だけが使う純粋な関数も、起動時に要る関数と同じファイルに置くと Entry に入る。** #128 の修正では、Front Matter の差し替えと新設（`replaceFrontmatter`・`addFrontmatter`）を `frontmatter-edit.ts` に分け、Raw / Fields の変更を文書に入れる処理を App から Metadata のチャンクへ移した。画像の貼り付けも、拡張（貼り付けを受けるところ）だけを Entry に残し、保存して挿入するところ（`image-paste-insert.ts`）は貼り付けたときに読む（110.31 → 109.83 kB）。
- **遅延画面だけが使う Editor の拡張は、`extensions.ts` に足さず初めて使うときに `StateEffect.appendConfig` で入れる。** #124 の Front Matter の付け替えを取り消せるようにする `invertedEffects` と、Editor の変更通知より先に走る `Prec.highest` の updateListener は、比べる画面のチャンク（`features/compare/editor-content.ts`）に置いた。Editor は `StateEffect.reconfigure` を使わないので、入れた拡張は Editor を作り直すまで残る。入れるのは「変更が無ければ早く抜ける」判定より前にする（文字が同じ版を初回に戻すと入らず、後のメタデータ変更が履歴に積まれなかった）。文書だけを `documentService.edit` で替えて本文の先頭が動くと Editor とずれるので、Editor にも同じ変更を出す（「Metadata を追加」の空行）。
- **遅延読み込みが終わる前の状態を、読み込んだ部品がマウント時に読む** → 待つ間に文書が替わると、替わった先を相手にする（#124 の変更履歴）。開こうとしたときの対象（path と loadId）を state に持って渡し、マウント時に違えば閉じる。テストでは `vi.mock` の factory で import を待たせると、初回の読み込み中を作れる（`src/app/history-lazy.test.tsx`）。
- **`lazy()` にした部品の CSS が効かなくなる** → CSS の import も一緒に遅れる。最初から要る要素（#87 の `moreMenu`）の CSS は元のファイルに import を残す。
- **動的 import のあとに古い状態を使う** → `await` の間に文書やモードが変わる。読み込んだあとに対象（Read モードかどうか、今の本文）を取り直す（#84）。
- 別のビルドを比べるために作業場を足すとき、`node_modules` を junction で共有した worktree を `git worktree remove --force` すると、junction の先（元の `node_modules`）の中身が消える。比べるビルドは `git stash` を使わず、WIP コミットと `git checkout <sha> -- src` で行う。

## 根拠

- #128 #129 の修正 PR（`frontmatter-edit.ts`・`image-paste-insert.ts`。Entry JS 109.83 kB）、PR #124（変更履歴の command を `native-bridge/history.ts` へ。レビュー対応後 Entry JS 109.987 kB）、PR #84（読了時間の動的 import）、#87（`SidebarContextMenus` の `lazy()`）、#89（上限を 112 kB に）、#95（Entry JS 111.47 kB → 98.6 kB、上限 112 kB → 110 kB）
- `.specs/quality/guards.md` の G-010（バンドルサイズの上限）・G-003（通知の統一ルール）
- `src/ui/preloadable.tsx`、`src/app/App.tsx::preloadWhenIdle`、`scripts/check-bundle-size.mjs::VENDOR_CHUNK_NAMES`
- React の `lazy`: https://react.dev/reference/react/lazy
