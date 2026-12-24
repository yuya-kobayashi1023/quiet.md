# 手順書: 小さなテスト追加 PR の作り方

難しさ L1（`.specs/org/growth.md` の段階）。受け入れ基準（AC）の 1〜3 項目に、根拠になるテストを足す PR。製品コードは変えない。
製品コードを変えないと通らない（テストが失敗する＝バグを見つけた）ときは、**止めて**リーダーに報告する（L2 の仕事に切り替わる）。

## 渡されるもの（無ければ受ける前に聞く）

- 対象の AC ID（例 `AC-I-8`）と、テストを置く層（単体 `src/**/*.test.ts(x)` / ブラウザ E2E `e2e/` / 実アプリ E2E `e2e-native/`）
- 完了の条件（このページの「完了の条件」と同じなら省略してよい）

## チェックリスト

1. [ ] 最新の master からブランチを切り、**すぐ draft PR を開く**（`AGENTS.md` §11。本文はテンプレートのまま、目的と AC ID だけ書く）
2. [ ] `.specs/quality/acceptance-criteria.md` で対象の AC の文を読む。テストで確かめるのは **その文に書いてあることだけ**
3. [ ] 同じ層の近いテストファイルを 1 つ開き、書き方（setup・ヘルパー・待ち方）をそろえる。新しいヘルパーやライブラリを足さない
4. [ ] テスト名を **AC ID で始める**（`"AC-I-8: …"`。複数なら `"AC-M-3 AC-I-8: …"`）。check-drift が名前で根拠を照合する
5. [ ] `skip` / `only` / `todo` / 条件つきの登録 / 本体の途中の `return` を書かない（check-drift が止める。§7）
6. [ ] 固定時間の `sleep` で待たない。E2E は `expect.poll` / `toBeVisible` などの条件待ち、単体は疑似時計（`vi.useFakeTimers`）
7. [ ] テストが **本当に失敗できる** ことを一度確かめる（期待値を 1 文字変えて落ちることを見て、戻す）。結果を PR 本文に 1 行書く
8. [ ] AC の行を `- [ ]` から `- [x]` にし、末尾を `— 根拠: \`ファイル::テスト名の一部\`` にする（E2E を根拠にするときは、テスト名の一部に AC ID を含める）
9. [ ] 自己検査（下）をすべて通す
10. [ ] PR 本文の「変更内容」「確かめたこと」「学び」を書き、引き継ぎメモを更新して Ready for review にする

## 自己検査（決定論的。全部が成功するまで出さない）

```bash
npm run check          # 最後に「Tests  N passed」。failed / skipped が 0
npm run lint           # 出力なしで終了コード 0
npm run check:drift    # 「drift check ok (…)」で終了コード 0
npm run e2e            # e2e/ にテストを足したときだけ。足したテストが passed に含まれる
git diff --stat origin/master   # 製品コード（src/ の *.test.* 以外、src-tauri/src）が出てこない
```

`e2e-native/` に足したときは、手元で動かせなければ（`docs/knowledge/msvc-linker-cargo-test.md`）CI の「Playwright (実アプリ + 実ファイル IO)」の結果を見てから完了にする。

## 完了の条件（機械的に確かめられる形）

- 上の自己検査がすべて成功している
- PR の 4 つの必須チェックが緑で、mergeable が CLEAN（`gh pr view <番号> --json mergeStateStatus,statusCheckRollup`）
- `acceptance-criteria.md` の対象 AC が `[x]` で、根拠が今回のテストを指している

## よくある差し戻し（レビューの指摘をここに足す）

- AC に書いていないことまで確かめていて、仕様が変わったときに無関係に壊れる → AC の文だけを確かめる
- 原本を守れても一時ファイルの作成失敗で競合の通知が消えた → 旧版での保存と一時名の衝突を同時に起こし、原本の内容と `CONFLICT` の両方を検査する（#75）
- テスト名に AC ID が無く、`acceptance-criteria.md` の根拠と結びつかない → 手順 4
- 失敗を一度も見ていないテストが、実は何も確かめていなかった → 手順 7
- 実ファイルの更新を保存応答の到着とみなし、仮想時計を止めて再予約を待ち続けた → 応答を遅らせて再現し、上限付きで待つ間も時計を進める（#74）
- 実アプリ E2E が 1 回落ちたのを、直前にマージされた機能の後退と決めつけた → 仮説ごとに「master 単体・同じ SHA の再実行・同じ run のほかのテストの時間・失敗後のスクリーンショットとログ」で否定か肯定かを表にしてから直す（#100、`docs/knowledge/e2e-failure-wait-vs-save-bug.md`）

## 良い例

PR #100 のコメント「run 50064255930 の `file-io.spec.ts:77` 失敗の原因」（Antigravity／Gemini）。仮説 3 つを表で切り分け、テストの待ち方が原因と示した。
E2E の失敗を調べて PR に書くときは、この表の形（仮説・結果・根拠）をそのまま使う。

PR #61（Settings Modal のテスト追加）。AC ID で始まる名前・近いテストと同じヘルパー（`mountWithOpener` / `key`）・コメントで手順の区切りを示す書き方。
このテストを足す途中で、disabled の要素で focus trap が破れるバグが 2 件見つかり、別に修正してガード G-016 になった（手順の冒頭の「止めて報告」）。

```tsx
it("AC-M-3 AC-I-8: Tab / Shift+Tab で Modal 内に focus を閉じ込め、disabled 要素を飛ばす", async () => {
  const { open } = mountWithOpener();
  await open();

  const done = host.querySelector<HTMLButtonElement>(".settings-done")!;
  const lastGeneral = host.querySelector<HTMLButtonElement>(
    'button[aria-label="起動時に前回のノートを開く"]',
  )!;

  // 先頭から Shift+Tab で末尾へ
  expect(document.activeElement).toBe(done);
  key("Tab", { shiftKey: true });
  expect(document.activeElement).toBe(lastGeneral);
  // …
});
```

根拠の行（`acceptance-criteria.md`）:

```text
- [x] AC-M-3 Modal focus trap — 根拠: `e2e/settings.spec.ts::AC-M-3 AC-I-8:`, `src/features/settings/SettingsModal.test.tsx::AC-M-3 AC-I-8:`
```
