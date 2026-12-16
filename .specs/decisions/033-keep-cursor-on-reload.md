# ADR-033 — 外部変更の読み直しでカーソル・選択・スクロールを引き継ぐ

Status: Accepted

## 背景

外部変更の読み直し（AC-K-2）と、競合バナーの「ディスクから再読込」は、`loadId` を Editor の key に
含めて Editor を作り直す方式に一本化している（AUTO-058 / AUTO-065）。Editor へ外から本文を
流し込む経路を持たないので、読み直したあとの入力が古い本文から作られ、外部変更を上書きする
ことがない。#36 でこの形にしたのは、その上書き（データ消失）を直すためだった。

一方で作り直すと、カーソルは「前回ノートを離れたときの位置」（`cursorPositions`）へ戻り、
選択とスクロールは失われる。編集中の文書を別のツールが書き換えるたびに、書いていた場所を
見失う。

`file-lifecycle.md` §4 は「やむを得ず reload する場合も transaction で差分を適用し、
selection を明示的に引き継ぐ。Editor を再 mount させない」としていたが、実装は再 mount に
なっており、selection の引き継ぎも無かった。

## 決定

- 読み直しは今までどおり `loadId` で Editor を作り直す。Editor の中で本文を差し替える
  経路（in-place reload）は作らない。上書き事故を防いでいる仕組みには手を入れない。
- 作り直す直前に、古い Editor から **本文・選択範囲（全 range と向き）・フォーカスの有無・
  Editor pane の scrollTop** を写し取る。新しい Editor が立ち上がったら、選択を新しい本文上の
  位置へ写して selection だけの transaction で戻し、scrollTop とフォーカスを戻す。
  - 写し取るのは「同じ文書で `loadId` だけが変わった」ときに限る。開く・閉じる・Rename・
    文書の切替では従来どおり記録した位置（`cursorPositions`）へ戻す。
  - selection だけの transaction は `docChanged` にならないので、`onChange` も dirty も起きない。
    本文の正は常に新しい Editor（= ディスクから読んだ内容）にある。
- 位置の写し方は、前後の本文で一致する先頭と末尾を除いた「変わった範囲」だけで決める
  （`src/domain/document/reload-position.ts`）。
  - 変わった範囲より前の位置はそのまま、後ろの位置は長さの差だけずらす（同じ文字の上に残る）。
  - 変わった範囲の中の位置は、先頭からの距離を保ちつつ範囲の終わりを越えないように丸める。
    本文が短くなって位置がはみ出す場合は文末へ丸める。サロゲートペアの途中には置かない。
- スクロール位置は Editor の外側の pane（`.editor-pane`）の scrollTop をそのまま戻す。
  CodeMirror の初回計測のあとにもう一度入れ直す。Read では Editor が隠れており、Preview は
  作り直さないので、Preview の scroll はそのまま残る。

## 理由

- in-place reload（Editor の中で本文を transaction で差し替える）は、読み直しの transaction を
  自分の編集と見分ける印（`Transaction.remote` など）を `onChange` 側で正しく除外し続ける
  必要があり、その抜けがそのまま上書き事故になる。作り直す方式なら、古い Editor はもう
  存在しないので、この種の事故が構造的に起きない。
- 失うのは「位置」だけなので、位置だけを引き継げば利用者から見た差は無くなる。
- 差分を前後の共通部分で見るのは、外部の変更（同期ツール・他のエディタの保存・`git pull`）
  の多くが 1 か所に集まるため。行と桁で戻すより、前に行が足されたときに同じ文字へ戻れる。

## 影響

- Undo 履歴は読み直しで消える（従来どおり）。読み直しの前の状態へ Undo で戻せないのは、
  ディスクの内容を Undo で取り消せないことと同じ扱い。
- `file-lifecycle.md` §4、`acceptance-criteria.md` K に反映した。
