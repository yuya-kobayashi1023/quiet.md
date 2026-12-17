# 競合の決定は「見せた外部の版 B」にだけ書き、重複通知は版全体で照合する

- 最終確認日: 2026-12-18

## 要点

- 比べる画面からの決定（すべて自分・すべて外部・部分的な取り込み）は `documentService.decideConflict(b, …)` に集める。`b` は開いたときに読んだ外部の版で、決める直前に (1) 通知で覚えた版（`incoming`）が `b` のままか、(2) 退避のあとディスクが `b` のままか、を照合する。外れたら書かずに `"changed"` を返し、App が今の版で差分を作り直す（AC-T-8）。
- 部分的な取り込みは、組み立てた本文を `ConflictResolution.content` で保存 command に渡す。`session.text` は原本に書けてから替える。先に替えると、失敗したときに Editor と `session.text` がずれる。
- 「すべて外部の版」は `reloadFromDisk(b)`。読んだ版が `b` でなければ入れない（見ていた差分と違う内容を黙って入れない）。banner の「ディスクから再読込」は差分を見ていないので、引数なしで今のディスクを読む。
- B の重複通知を無視する照合（`resolving`）は、本文のハッシュだけでなく mtime・大きさまで同じ版に限る（`sameRevision`）。ハッシュだけだと、保存の成功後（控えの削除待ち）に外で B と同じ本文が書き直された本物の変更まで捨て、画面が古いまま残る（#116）。

## ハマりどころ

- 比べる画面は差分（`ConflictDiff`）を持たず、Worker から受け取った 1 列の本文（`CompareModel`）だけを持つ。結果は `assembleFromModel` で組み立てる。`assembleResult` と同じになることを、選び方の全組み合わせで単体テストしている。
- かたまりのボタンは CodeMirror の block widget。選択が替わると widget が作り直されてフォーカスが外れるので、キーボード（`Alt+↑` / `Alt+↓`・`Enter`）で動かしたときだけ、描き直したあとにボタンへフォーカスを戻す。
- 部分的な取り込みの前の退避（`setAside`）は live の recovery snapshot を `discarded/` へ移す。決めずに競合へ戻るときは、定期書込を待たずに live の snapshot を書き直す（直後に落ちても復元の確認に出す）。
- browser fallback の `externalWrite` の mtime は `Date.now() + 1`。fake timers のまま同じ本文を 2 回書くと mtime も同じになり、#116 の再現にならない。`vi.setSystemTime` で時刻を進めてから書く。

## 根拠

- ADR-038 §3 / §4、AUTO-137、G-063、#116
- `src/services/document-service/document-service.test.ts` の AC-T-5・AC-T-8・#116、`src/app/conflict-compare.test.tsx`
