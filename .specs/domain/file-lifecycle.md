# File Lifecycle

## 1. Open

```text
select file
→ stat
→ read bytes
→ detect encoding
→ detect line endings
→ parse frontmatter
→ load editor
→ clean
→ start watch
```

ファイルをOpenしただけでは書き戻さない。

---

## 2. New

[DRAFT]

```text
New Note
→ determine directory
→ temporary/default filename
→ create file
→ activate
→ rename mode
```

### Collision

`Untitled.md`が存在する場合:

```text
Untitled 2.md
Untitled 3.md
```

等。

---

## 3. Edit

Editor / Title / Metadataの編集は同じDocument dirty stateへ統合。

複数の別々なDirty flagを持たない。

---

## 4. Autosave

[DECIDED: U-008] 700ms idle debounce + 即時save条件。Autosave前後でカーソル位置・選択・スクロールを保持する。

確定trigger:

- 最終入力から700ms
- Document switch前
- Window blur
- `Ctrl/Cmd+S`
- App close前

自動保存をオフにした場合、入力後のタイマーと Window blur での保存を止める。
明示保存と、文書を離れる前の保存は維持する（ADR-029）。
保存中に入力があれば最後の版まで保存する。失敗・競合・外部削除があれば切替を中止する。

### Autosaveが編集状態を壊さないこと

**Autosaveの前後で、カーソル位置・選択範囲・スクロール位置を変えない。**

- 保存はmemoryの内容をディスクへ書く一方通行にする。保存処理からEditorのstateへ書き戻さない
- 自分のsaveによるwatch eventはcontent hashで抑制する（U-028）
- 保存ではEditorコンポーネントを再mountさせない
- ディスクから読み直す場合（外部変更・「ディスクから再読込」）はEditorを作り直し、
  カーソル位置・選択範囲・スクロール位置を明示的に引き継ぐ（ADR-033）

---

## 5. Atomic save

必須推奨。

```text
serialize
→ temp file write
→ fsync/flush where appropriate
→ 原本を読み直して期待する版と照合（U-028）
→ atomic replace/rename
→ update disk revision
→ clean
```

直接既存ファイルへ途中まで上書きしない。

期待する版を付けた保存（開いている文書の保存はすべて）で、保証すること・しないこと（AUTO-080、#77、G-030）:

- 保証する: 最後の照合の読取りを始める前に終わっていた外部の変更・削除に対して、原本を置換も再作成もしない。
  読み取った内容が期待する版と違えば `CONFLICT`、原本が無ければ `NOT_FOUND`、読み取れなければそのエラー（`PERMISSION_DENIED` など）を返す。
- 保証する: 書込み・同期・照合・置換のどれが失敗しても原本は変わらず、自分で作った一時ファイルを削除する。
- 保証しない: エラーなら必ず未置換であること。置換に成功したあと、原本のメタデータ取得（`std::fs::metadata`）に失敗すると、置換はすでに行われていても保存はエラーを返す。
- 保証しない: 最後の照合の読取りから rename が終わるまでの間の外部の変更・削除。照合と rename は 1 つの操作にできないため、
  この間の変更は上書きされて履歴にも残らず、削除された原本は作り直されうる。
- 保証しない: 一時ファイルの削除そのものが失敗したときと、途中でプロセスが落ちたときの一時ファイルの後始末。
- 照合は内容のハッシュだけで行う（mtime・size は版の情報として持つが、一致の判定に使わない）。外部で書き直されても内容が同じなら、競合にしない。

Platform差異はRust/File serviceで吸収。

---

## 6. Save error

```text
saving
→ IO error
→ save_error
```

Dirty contentはmemoryに保持。

UI:

- File rowにwarning
- Message
- Retry
- Save As…

Status barの小さな色だけで済ませない。

---

## 7. Rename

明示操作だけ。

Flow:

```text
Rename
→ inline filename edit
→ validate
→ filesystem rename
→ update workspace metadata (archived / pinned / lastOpened)
→ update watcher
→ update breadcrumb
```

### Invalid

OS禁止文字・同名collisionをInline error。

Titleは変えない。

---

## 8. Archive

[DECIDED: U-005] 論理Archive。実ファイルは移動しない。Archiveしても同名ファイルは作れない点は制約として受け入れる。

推奨:

```text
archive metadata = true
```

ファイルpathは維持。

SidebarのNotesからArchiveへ移る。

Undo可能（Toastから。U-026）。

Archiveしてもファイル名は解放されない。
Archive済みの `note.md` がある状態で、同じフォルダに新しい `note.md` は作れない。
New Note時の衝突はU-015の連番規則で回避する。

---

## 9. Restore

Archive metadata解除。

Notesへ戻す。

---

## 10. Delete

[DRAFT]

MVPでは通常UIにDeleteを出さない案を推奨。

必要なら、

- Move to OS Trash
- Never permanent unlink by default

を推奨。

---

## 11. External modification

[DECIDED: U-010] File watcherは既定ON。Cleanは自動Reload、DirtyはConflict。

### Clean

```text
watch event
→ verify not self-save
→ reload
```

### Dirty

```text
watch event
→ conflict
→ stop autosave overwrite
```

重要: Dirtyなmemory内容で外部変更を黙って上書きしない。

競合の banner の「差分を見る」で、自分の版と外部の版の差分を見て、かたまりごとに取り込める（ADR-038）。
「自分の変更を残す」と部分的な取り込みでは、上書きの直前に外部の版を変更履歴に残す。残せなければ上書きしない（ADR-037 / ADR-038）。

---

## 12. External deletion

```text
file removed outside app
```

UI:

```text
This file was removed outside the editor.

Save a copy
Close
```

DirtyならSave a copyを強く推奨。

---

## 13. Close document/window

### Clean

即時。

### Dirty

Autosave。

### save_error

Modal:

```text
Changes could not be saved.

Save As…
Discard
Cancel
```

競合・外部削除で保存できない場合も、終了時には同じ選択肢を出す。
退避先の選択を取り消した場合、書き込みに失敗した場合、確認中に本文が変わった場合は閉じない。

---

## 14. Crash recovery

[DECIDED: U-014] 復元 UI は ADR-035。

Dirty bufferをApp Dataへ短周期Snapshot（4秒。AUTO-010）。

正常save時は消す。

Crash後、snapshot が残った文書を開くと:

```text
open
→ read snapshot（ディスクと同じなら黙って消す）
→ snapshot の本文を Editor へ（saveState: recovered。autosave しない）
   snapshot が元にした版（base）から原本が変わっていたら、保存は base で照合して競合にする（ADR-035 追記・#76）
→ Inline banner「前回保存されなかった変更を復元しました」
   ├ 復元した内容で続ける → dirty → 通常の保存 → snapshot を消す
   └ ファイルの内容に戻す → ディスクから再読込 → snapshot は App Data 内へ退避（消さない）
```

選ぶまでディスクの Markdown は書き換えない。選ばずに離れたら snapshot に残し、次に開いたときにまた出す。

ユーザーが未保存の本文を捨てる操作（復元を断る・競合の再読込・保存失敗時の破棄）でも snapshot は消さず退避する。
snapshot を本当に消すのは正常 save のあとだけ。

古い snapshot からの競合で「自分の変更を残す」を選んだら、原稿と base を維持したまま外部版を別に退避し、成功した版だけを上書きする。
この保護は改名や再競合をまたいで保存成功まで続く（ADR-039）。退避中の再競合・外部削除・通知遅延・削除後の再作成（`Created` 単独通知を含む）は単一の `SaveFlow` と削除世代カウンタ `deleteEpoch` で収束再照会し、退避に失敗したら競合のままにする（ADR-041）。

保存した本文の版は変更履歴（ADR-037）が持つ。recovery snapshot は版にしない。

Markdown本体を壊さない補助機能。snapshot の読み書きに失敗しても原本への保存は止めない（控えめな Toast で知らせる）。

---

## 15. File watcher race

Productionで明示的にテストする。

例:

1. save temp
2. rename
3. watcher event
4. self-changeをexternal扱い
5. reload
6. cursor position lost

これを避けるため、save transaction ID / revision比較等を使う。
