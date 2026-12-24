# 手元の E2E が、別の worktree の dev サーバーを見てしまう

- 最終確認日: 2026-12-24

## 要点

- ブラウザ版 E2E は 5173 番の固定ポートを使い、手元では動いているサーバーを再利用する（`playwright.config.ts::reuseExistingServer`）。別の worktree が先に 5173 番を使っていると、**自分のコードではなくその worktree のコードをテストする**。警告は出ない。
- 手元では `CI=1 npx playwright test …` で回す。再利用せず、使用中なら `http://localhost:5173 is already used` で止まる。空くのを待って回し直す。CI は常にこの形なので影響しない。

## ハマりどころ

- **わざと壊したのにテストが通る、足したばかりの関数が `is not a function` になる。** どちらも自分のコードが配信されていない印。`Get-NetTCPConnection -LocalPort 5173 -State Listen` で持ち主のプロセスを見る。
- 通った結果も信用できない。並行して作業しているときは、`CI=1` を付けずに通った結果を PR の根拠にしない。

## 根拠

- PR #127（変異の確認が 1 回無効になり、`CI=1` で 5173 番が使用中だと分かった）
- `playwright.config.ts::reuseExistingServer`、`vite.config.ts::strictPort`
