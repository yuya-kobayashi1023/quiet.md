# 静かな表現の使い分け（`QuietStatus` / `.status-cue` / `.is-quiet-flash`）と、通知を足すときの判断

- 最終確認日: 2026-12-19

緊急度の区分と check-drift で落ちる形は `quiet-notifications.md`。ここは `知らせるだけ` の出し方の選び方と実装の癖を扱う。

## 要点

- 3 つは別々の部品ではなく、`src/app/App.tsx::notifyQuiet` の 1 回の呼び出し `(読み上げ文, cue, flash するパス)` で出し分ける。約 2 秒で全部まとめて消える。
- `.sr-only` の読み上げ（`QuietStatus`）は **常に出る**。`.status-cue` と `.is-quiet-flash` は、目で結果が分からないときに足す。

| 部品 | 使う場面 | 指定 | 今の例 |
|---|---|---|---|
| `QuietStatus`（目に見えない） | `notifyQuiet` のすべて。画面の変化だけで足りるならこれだけ | 第 1 引数 | ノートを開いた Write / Split でのフォーカスモード切替 |
| `.status-cue`（Status bar 端の小さな文字と点） | 画面のどこも変わらない操作 | 第 2 引数。`true` は読み上げ文と同じ文、文字列は別の短い文 | パスをコピー、タイプライター切替（次の入力まで本文が動かない）、Read 中やノート未選択でのフォーカス切替 |
| `.is-quiet-flash`（Sidebar の行の色が約 1.2 秒で戻る） | 結果や対象が特定の行にある | 第 3 引数（パスの配列） | 複製、戻す、ピン止め、パスをコピー（対象行） |

`notifyQuiet` を使わないローカルな返し方もある。問題バナーのコピー保存はボタンの Check（`BannerAction.done`）で返す（読み上げは `notifyQuiet`）。Check は `notifyQuiet` の枠ではなく `App.tsx::copied` が持つので、ほかの静かな通知が出ても約 2 秒残る。

## 通知を追加するときの判断フロー

1. **データが失われそうか** → 持続する `ProblemBanner`。下へ進まない。
2. **利用者が次に何かする必要があるか**（失敗・前提不足・取り消し） → 操作箇所のインライン表示。操作元が閉じる経路だけ `showToast({ urgency: "action_required", ... })`。
3. **明示した問い合わせや書き出しへの直接の回答か** → `direct_response_exception` は固定の 2 か所だけ。増やすには ADR-036 と check-drift の許可一覧の更新が要る。
4. 残りは `知らせるだけ`。Toast は出さない。
   - 画面そのものや操作元が変わって分かる → 追加の表示なし（必要なら読み上げだけ）。
   - 対象の行がある → `flash` にパスを渡す。
   - 見て分かる変化がどこにも無い → `cue` も渡す。両方当てはまれば両方（例: パスをコピー）。
5. 呼び出し元が `App.tsx` の外なら、依存として `notifyQuiet` を受け取る（`src/app/sidebar-actions.ts::SidebarActionDeps`）。新しいライブリージョンや表示部品は作らない。

## ハマりどころ

- **通知が途中で消える** → 枠は 1 つだけ。次の `notifyQuiet` が読み上げ文・cue・flash をすべて置き換える。続けて 2 回呼ばず、1 回にまとめる。消えては困る表示（コピー保存の Check など）は枠に入れず、自分の state とタイマーを持たせる（#107）。
- **E2E で通知を確かめる前に消えている** → 操作の前に `e2e/fixtures.ts::pauseClock` で時計を止め、消えるところは `page.clock.runFor` で進める。止めずに `srStatus` / `statusCue` を見ると check-drift（G-005）が落ちる。Toast は再描画のたびに秒を数え直すので、ぴったりの秒数で消えるとは確かめない。
- **最近のファイルの行が flash しない** → `RecentList` は絶対パス（`file.path`）としか照合しない。ツリー（`Sidebar`）は `path` と `relativePath` の両方を見る。相対パスを渡す操作（戻す・ピン・複数選択）はツリーの行だけが光る。
- **開いているノートの行が flash しない** → CSS が `:not(.is-active)` で除いている。その行だけが結果の手がかりなら `cue` を足す。
- **`prefers-reduced-motion` では flash が何も見えない** → アニメーションを止めるだけで、代わりの色は無い。flash だけを唯一の手がかりにしない。`.status-cue` は動かずに約 2 秒表示される。
- **集中表示（zen）で cue が出ない** → `App.tsx` が zen のとき `TopBar`、それ以外は `StatusBar` に `cue` を渡す。新しい cue の置き場を作るときは両方を考える。
- **check-drift は `notifyQuiet` の使い分けを見ない** → `.status-cue` は `aria-hidden` でロールを持たず、cue の出し過ぎや flash の渡し忘れは CI で落ちない。単体テストと E2E で確かめる（`e2e/fixtures.ts::srStatus` / `statusCue`）。

## 根拠

- ADR-036（`.specs/decisions/036-quiet-status-notifications.md`）§2.1・§2.3、PR #94、issue #107
- `src/app/App.tsx::notifyQuiet`、`src/features/shell/focus-toggles.ts::focusToggleFeedback`
- `src/ui/components/Banner.tsx::QuietStatus`、`src/features/shell/TopBar.tsx::renderCue`
- `src/features/shell/shell.css::status-cue-fade`、`src/features/sidebar/sidebar.css::quiet-row-tone`
- `src/features/sidebar/Sidebar.tsx::is-quiet-flash`、`src/features/sidebar/RecentList.tsx::flash`
