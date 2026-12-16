# ruleset の up-to-date 必須と、台帳 ID の衝突

- 最終確認日: 2026-12-16

## 要点

- master の ruleset は、4 つの必須チェック（型チェックとテスト / Rust のテスト / Playwright (vite dev) / Playwright (実アプリ + 実ファイル IO)）に加えて、
  **ブランチが最新の master を含むこと（up-to-date、`strict_required_status_checks_policy`）** を求める。
- だから、ほかの PR がマージされるたびに、開いている PR は master に追従し、**4 つのチェックをもう一度通す**必要がある（実アプリ E2E は時間がかかる）。
- 並行する PR が、台帳の「次の空き番号」（ガード `G-NNN`、`AUTO-NNN`、`ORG-NNN`、`IDEA-NNN`、ADR 番号）を同時に取ると衝突する。
  **番号はマージ直前に master を見て確定する。** 本文に「master の次の空き番号」と、どの PR が何番を使っているかを書く。

## ハマりどころ

- 衝突しても git の競合にならないことがある（別の行に同じ番号の項目が足される）。`npm run check:drift` が ID の重複を検出するので、追従後に必ず流す。
- 実例: #58 は rebase 後に、先に入った PR が使った G-016〜G-022・AUTO-068〜070 を避けて G-023・AUTO-071 に振り直した。
  #69 は G-024 が #68 で使用済みのため G-025、AUTO-073 が開いている #67 で使われていたため AUTO-074 にした。G-040 は #66 が飛び番で取った。
  そのため `guards.md` の項目は番号順に並んでいない（台帳の並びは問わない）。
- 追従のたびに全チェックが走り直すので、複数の PR を同時にマージ可能にしようとすると互いに BEHIND を作り合う。
  マージは 1 本ずつ、緑になったものから順に。

## 根拠

- GitHub の ruleset（`gh api repos/{owner}/{repo}/rulesets/{id}` の `required_status_checks`）
- PR #58 / #66 / #68 / #69 の本文、`.specs/quality/guards.md`、`scripts/check-drift.mjs`（ID の重複検査）
- GitHub Docs「Require status checks to pass before merging」: https://docs.github.com/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets
