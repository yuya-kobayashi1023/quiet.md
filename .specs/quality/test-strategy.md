# Test Strategy

## 1. 方針

UI Snapshotだけでは不十分。

以下を分ける。

1. Unit
2. Domain
3. Native integration
4. Component
5. E2E
6. Manual platform regression

---

## 2. Unit tests

### Front Matter

- no frontmatter
- valid YAML
- array tags
- nested unknown field
- comments
- quoted strings
- invalid YAML
- `---` inside body

### Markdown

- heading parse
- table
- code fence
- TOC extraction

### Filename

- truncate UI logic
- invalid Windows chars
- collision

---

## 3. State tests

Save state:

```text
clean → dirty → saving → clean
```

Failure:

```text
dirty → saving → save_error
```

Conflict:

```text
dirty + external change → conflict
```

---

## 4. Filesystem integration

Temporary directoryで実ファイルを使う。

- read
- atomic save
- rename
- permission failure
- delete externally
- modify externally
- watcher self-save suppression

---

## 5. Editor tests

Production editor engineで、

- Japanese IME
- Composition event
- Undo
- Large paste
- Selection
- Syntax highlight
- Line wrap
- Split resize

を確認。

IMEは自動テストだけでなくManual必須。

### 日本語変換の確認（AC-C-2 / AC-Q-8 / AC-Q-9）

- 自動検査では WebView2 に CDP で合成した変換を渡す（`e2e-native/file-io.spec.ts`）。通常入力の直後に変換を開始し、仮想時計で自動保存の 700ms を越える。実ファイルには通常入力までが残り、確定時は確定文字だけが続き、取消時は通常入力までに戻ることを照合する。
- 実機確認では Windows 11 の Microsoft IME をひらがなにし、別々のテスト用ノートで Live と Source を試す。自動保存をオンにし、通常入力の直後に「にほん」を変換して 1 秒以上待つ。フォーカスを移すと保存が走るため、原本は事前に起動した別プロセスで記録する。Enter で「日本」を確定する場合と、Esc で未確定文字が消えるまで取り消す場合で、変換中・保存後・開き直した後の本文を比較する。文字の欠落・重複、余分な改行、取消文字の残留がないこと。
- 変換中に F8 と F9 を別々に押す。半角カナ・全角英数への変換が働き、アプリのフォーカスモード・タイプライターモードが切り替わらないこと。両モードを有効にしても変換中のスクロールと薄める範囲が変わらないこと。対象 SHA、Windows・WebView2・IME の版と各結果を記録する。合成入力の成功で実機確認を完了扱いにしない。

---

## 6. UI component tests

- Sidebar expand/collapse
- Settings open/close
- TOC open/close
- Front Matter Fields/Raw
- Theme switch
- Dirty dot
- Tooltip
- New Note

---

## 7. E2E scenarios

### Scenario 1: Create and autosave

```text
Open workspace
→ New Note
→ Rename
→ Type
→ Dirty dot
→ Autosave
→ dot disappears
→ restart app
→ content remains
```

### Scenario 2: External edit

```text
Open file
→ external process edits file
→ app reloads
```

### Scenario 3: Conflict

```text
Open file
→ type locally
→ external process edits file
→ conflict UI
→ Keep mine
```

### Scenario 4: Front Matter

```text
Open YAML document
→ Fields edit title
→ Raw reflects
→ Preview metadata reflects
→ save
→ unknown YAML key remains
```

### Scenario 5: Split scroll

```text
Open long document
→ Split
→ Editor has one vertical scrollbar
→ Preview has one vertical scrollbar
→ no nested editor scrollbar
```

---

## 8. Visual regression

Light / Darkで主要画面Screenshot。

対象:

- Write
- Split
- Read
- Sidebar collapsed
- TOC
- Settings
- Metadata expanded
- Tooltip
- Save error
- Conflict

Pixel-perfect固定ではなく、大きなRegression検出用途。

---

## 9. Accessibility tests

- Tab order
- Focus trap
- Esc
- aria labels
- contrast
- reduced motion

---

## 10. Platform matrix

### Windows

最低1つのWindows 11環境で毎release確認。

配布する NSIS の上書き更新は [v0.1.9 からの検証手順](../../docs/nsis-upgrade-check.md) に従い、隔離した Windows で行う。

### macOS

対応開始後に、

- keyboard
- Finder
- titlebar
- file permission

を別matrix化。

---

## 11. Acceptance mapping

各E2E / Integration test名にAcceptance Criteria IDを付ける方式を推奨。

例:

```text
AC-SAVE-004
AC-FM-007
AC-SPLIT-002
```

実装時に`acceptance-criteria.md`へIDを正式付与してもよい。

→ 採用した形は `AC-<節>-<番号>`（例 `AC-J-3`。定義は `acceptance-criteria.md` 冒頭）。
AC に項目の無い ADR 由来の挙動は `ADR-011:` のように ADR 番号で始める。
`acceptance-criteria.md` の `[x]` には根拠のテストを書き、`npm run check:drift` が実在と ID の一致を確かめる（`guards.md` G-003）。

## 12. E2E の実行（AUTO-056）

| 種類 | 置き場所 | 対象 | 実行 |
|---|---|---|---|
| ブラウザ | `e2e/` | `npm run dev` と同じ vite dev server（IO はメモリ上のフォールバック）。UI の流れ | `npm run e2e` |
| 実アプリ | `e2e-native/` | デバッグ版の Quiet（Windows / WebView2）。ディスク上の結果・外部変更 | `npm run e2e:native:build` → `npm run e2e:native` |

どちらも CI（`.github/workflows/e2e.yml`。ブラウザ版は `ubuntu-latest`、実アプリ版は `windows-latest`）で pull request と master への push に回る。
固定時間の待ちは使わない。時間そのものを確かめる場合（Autosave delay）は Playwright の clock で時計を止めて進める。

実アプリの E2E は、手元で回しても利用者が使っている画面のフォーカスを奪わない（AUTO-110、`guards.md` G-027）。

- 窓は `tauri.e2e.conf.json` の `focus: false` と作業域の外の位置で開き、前面に出さない。新しい窓も同じ設定を引き継ぐ
- 入力・クリックは CDP でページへ直接送る（Playwright の `keyboard` / `mouse` / `locator.click`、IME は `Input.imeSetComposition`）。
  OS のキー入力・クリップボード・`page.bringToFront()` は使わない
- 「Window を前面に出す」振る舞い（U-021 / ADR-018）は、アプリがページに残す前面化要求の回数（`e2e-native/fixtures.ts` の `focusRequests`）で確かめる。
  `document.hasFocus()` は Playwright が CDP で focus を模すため常に true になり、判定に使えない
- 見た目の規則（Accent の面積・focus ring・記号の色など）は、計算済みスタイルの数値でブラウザ版の E2E（`e2e/appearance.spec.ts`）に書く。
  人の目に残すのは、OS が描くもの（ダイアログ・本物の IME）と実時間に左右されるもの（入力の速さ）だけ（`acceptance-criteria.md` の「実機確認」）
