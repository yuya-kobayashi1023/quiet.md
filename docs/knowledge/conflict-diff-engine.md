# 競合時の差分の部品（`@codemirror/merge` を見送り、`src/domain/` に自前の差分を置いた理由）

- 最終確認日: 2026-12-17

## 要点

- 競合時の差分（ADR-038）は `src/domain/document/conflict-diff.ts` で計算する。行単位の Myers でかたまりを作り、かたまりの中は書記素（`Intl.Segmenter`）単位の Myers で違う文字を示す。
  `@codemirror/merge` は依存に入れていない（AUTO-130）。
- 計算の打ち切りは**時刻ではなく編集の数**（`MAX_LINE_EDITS` など）で決める。結果が決定論的になり、単体テストで境界を確かめられる。打ち切った範囲は 1 つのかたまりになり `precise: false`。
- 5 MB の文書（AC-T-13）: 離れた 100 か所ほどの違いで約 0.3 秒（正確）、3 行に 1 行が違う・全部違うものでも約 0.3 秒（粗い）。手元の Windows 機・vitest の計測。
  比べる画面（PR #93）は計算を Worker で行う（`src/features/compare/compute-compare.ts`）。
- 組み立て（`assembleResult`）は、すべて「自分」なら自分の版、すべて「外部」なら外部の版と**文字列として一致する**。この性質を固定の種のランダム 500 組で確かめている。
- 比べる前に BOM を外し CRLF を LF にそろえる（Rust の read と同じ。単独の CR は残す）。結果は LF・BOM なしなので、保存時に文書の `lineEnding` / `hasBom` へ戻す。

## ハマりどころ

- `@codemirror/merge` の `Chunk.build(a, b, { scanLimit: 500 })`（MergeView の既定の設定）は、両側が `scanLimit * 64`（3.2 万文字）を超える範囲を**1 つの変更**にまとめる。
  5 MB では文書全体が 1 かたまりになるのに、`precise` は true のまま（`crude` が立たない経路）。かたまりの数が 1 なら、まずこれを疑う。
- `scanLimit` を外して `timeout` だけにすると、5 MB では 120 秒たっても終わらなかった（文字単位の Myers が文書全体に掛かる）。
  vitest を止めても worker の node が残り、`node_modules` の rolldown のネイティブ binding を掴んだままになって `npm ci` が EPERM で失敗した。プロセスを止めてから入れ直す。
- `@codemirror/merge` の `unifiedMergeView` は、かたまりの承認・却下で**文書を書き換える**作り。ADR-038 の「比べる画面は読み取り専用、かたまりごとに自分 / 外部を選んで最後に決める」とは合わない。
- 遅延読み込みした場合の大きさ: `@codemirror/merge` の chunk は 30.07 kB（raw）、`import()` を 1 つ足すだけで Entry が約 90 B 増える（109.70 → 109.79 kB、上限 110.00 kB）。
  Entry は上限の 99.7% なので、PR3 の比べる画面は**画面ごと `lazy()` で読み込み、Entry に置く呼び出しは 1 か所だけ**にする。
- 文字単位の強調で、書記素を区切る前に 5 MB の文字列を `Intl.Segmenter` に通すと秒単位で遅い。長さ（UTF-16）で先に上限を外す（`diffMarks` の冒頭）。
- 長い段落（1 段落 1 行）が続く文書では、#90 の作りだと 1.8〜5 秒固まった（PR #90 のレビューの実測）。原因は 3 つ: 文字単位を出せなかったかたまりの分を総量の予算から引いていなかった、長さの前段の上限（2 万の 4 倍）を 75,000 文字のかたまりが通り全部を区切ってから捨てていた、粗い差分の大きなかたまりも行をつないでから捨てていた。
  今は、区切った分は結果に関わらず予算から引き、上限を超えたらその場で区切るのをやめる。長さは行をつなぐ前に数え、上限の 2 倍を超えたら区切らない。片側が空のかたまりは区切らずに全体を違いとする。回帰テストは `conflict-diff.test.ts::長い行`。
- 絵文字の ZWJ 結合（👨‍👩‍👧）・肌の色・結合文字の濁点（か + U+3099）は、書記素単位なので途中で割れない。UTF-16 の位置で返すので、CodeMirror の Decoration にそのまま使える。
- 末尾改行の有無の違いは、最後の空行（`""`）を足す・消すかたまりとして出る。比べる画面では「末尾の改行」と言い換えると分かりやすい。
- Light の文字の強調色（`--diff-*-mark`）は、全配色の `--text-subtle` で 4.5:1 を守るため、行の背景（`--diff-*-bg`）との差が小さい。色だけで見分けさせず、下線などの印と組み合わせる（AUTO-131）。

## 根拠

- ADR-038 §2 / §3、AC-T-2・AC-T-13・AC-R-7、IMPLEMENTATION-DECISIONS の AUTO-130・AUTO-131、PR #90
- `src/domain/document/conflict-diff.ts::computeConflictDiff`、`conflict-diff.test.ts::AC-T-13`、`src/ui/tokens/palettes.test.ts::AC-R-7`
- `@codemirror/merge` 6.13.0 の `dist/index.js::findSnake`（`scanLimit * 64` で 1 つの変更にまとめる分岐）
