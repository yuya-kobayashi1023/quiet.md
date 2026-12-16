# CodeMirror と IME の compose の扱い

- 最終確認日: 2026-12-16

## 要点

- IME の変換中（`compositionstart`〜`compositionend`）は、CodeMirror に中間のトランザクションが何度も来る。
  そのたびに `doc.toString()`・`onChange`・Preview の再パースを走らせると、長文で入力が引っかかる。
- Quiet の Editor は、変換中は同期を止め、**最初の変更でだけ** dirty の保護（`markPendingEdit`）を立てる。
  外部変更が来ても自動で読み直さず、競合として扱う（未確定の文字を失わない）。
- 確定時（`compositionend`、変換ではないトランザクション、`blur`）と、**次の `compositionstart` の前**に、未同期の確定分を必ず同期する。
- 変換中かどうかは `compositionstart` のフラグだけでなく、`view.composing` と `tr.isUserEvent("input.type.compose")` も見る。

## ハマりどころ

- `compositionend` のあとに、最後の compose トランザクションが **遅れて** 届くことがある。`compositionend` で 0ms タイマーを 1 回だけ張る作りだと、
  遅れた分は同期されず dirty のまま残る（次の入力か blur まで保存されない）。遅れて届いたら同期を予約し直す（#71）。
- 確定直後に次の変換が始まる（連続変換）と、前の確定分を同期し忘れやすい。`compositionstart` の頭で flush する。
- 変換途中で blur 保存したあと、同じ変換の続きを入力しても dirty に戻らない、という形の消失も起きた。テストは
  「flush 保存後の後続入力」「未確定中の外部変更」「遅延 IO での文書切替」を個別に固定している。
- jsdom では本物の IME は動かない。composition イベントとトランザクションの順序を手で再現して単体テストし、実ブラウザ E2E で補う。

## 根拠

- PR #58（長文編集の最適化と IME まわりの副作用の修正）、PR #71（遅れて届く確定の同期）、`IMPLEMENTATION-DECISIONS.md` AUTO-071、ガード G-023
- `src/features/editor/Editor.tsx::compositionend の 0ms 同期より後に最後の compose トランザクションが届いたら`
- `src/features/preview/large-doc-performance.test.tsx`、`e2e/external-reload.spec.ts`
- CodeMirror の `EditorView.composing` / `Transaction.isUserEvent`: https://codemirror.net/docs/ref/
