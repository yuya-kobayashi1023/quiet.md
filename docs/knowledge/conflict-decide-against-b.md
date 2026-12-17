# 競合の決定は「見せた外部の版 B」にだけ書き、重複通知は版全体で照合する

- 最終確認日: 2026-12-18

## 要点

- 比べる画面からの決定（すべて自分・すべて外部・部分的な取り込み）は `documentService.decideConflict(b, …)` に集める。`b` は開いたときに読んだ外部の版で、決める直前に (1) 通知で覚えた版（`incoming`）が `b` のままか、(2) 退避のあとディスクが `b` のままか、を照合する。外れたら書かずに `"changed"` を返し、App が今の版で差分を作り直す（AC-T-8）。
- 部分的な取り込みは、組み立てた本文を `ConflictResolution.content` で保存 command に渡す。`session.text` は原本に書けてから替える。先に替えると、失敗したときに Editor と `session.text` がずれる。
- 「すべて外部の版」は `reloadFromDisk(b)`。読んだ版が `b` でなければ入れない（見ていた差分と違う内容を黙って入れない）。banner の「ディスクから再読込」は差分を見ていないので、引数なしで今のディスクを読む。
- B の重複通知を無視する照合（`resolving`）は、本文のハッシュだけでなく mtime・大きさまで同じ版に限る（`sameRevision`）。ハッシュだけだと、保存の成功後（控えの削除待ち）に外で B と同じ本文が書き直された本物の変更まで捨て、画面が古いまま残る（#116）。ただし保存 command の応答待ちに届いた「同じ本文・違う版」の通知は、書き込みの前（Rust がハッシュで照合して上書きする）か後（書き戻された）かを区別できない。捨てても競合にしてもいけない。覚えておき、応答のあとでディスクの版を書いた版（mtime・大きさ・ハッシュ）と比べ、違えば外部変更として扱い直す（`inFlight.deferred`）。ふだんの保存で基準の本文が書き戻される場合も同じ窓がある。

## ハマりどころ

- 書いたあとも決定は終わっていない。控えの削除を待つ間に外部変更で読み直す（loadId が進む）ことがある。組み立てた結果を Editor に入れるのは、loadId と本文が決める前のままのときだけ（`decideConflict` の `apply`）。古い結果を流すと dirty になり、autosave が外部の版を上書きする。
- 退避（`setAside`）の間に C の通知が届くと session の参照が替わる。「失敗」ではなく「B から替わった」と読み、選び直させる。退避のあと書く・読み込む直前に、ディスクも B と照合する（すべて外部の版でも）。
- 競合の解消の保存の失敗は save_error にしない。save_error の再試行は B を知らない通常の保存になり、差分の入口も消える。

- 比べる画面は差分（`ConflictDiff`）を持たず、Worker から受け取った 1 列の本文（`CompareModel`）だけを持つ。結果は `assembleFromModel` で組み立てる。`assembleResult` と同じになることを、選び方の全組み合わせで単体テストしている。
- かたまりのボタンは CodeMirror の block widget。選択が替わると widget が作り直されてフォーカスが外れるので、キーボード（`Alt+↑` / `Alt+↓`・`Enter`）で動かしたときだけ、描き直したあとにボタンへフォーカスを戻す。
- 部分的な取り込みの前の退避（`setAside`）は live の recovery snapshot を `discarded/` へ移す。決めずに競合へ戻るときは、定期書込を待たずに live の snapshot を書き直す（直後に落ちても復元の確認に出す）。
- browser fallback の `externalWrite` の mtime は `Date.now() + 1`。fake timers のまま同じ本文を 2 回書くと mtime も同じになり、#116 の再現にならない。`vi.setSystemTime` で時刻を進めてから書く。

## 根拠

- ADR-038 §3 / §4、AUTO-137、G-063、#116
- `src/services/document-service/document-service.test.ts` の AC-T-5・AC-T-8・#116、`src/app/conflict-compare.test.tsx`
