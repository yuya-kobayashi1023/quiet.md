# 失敗バナーの「再試行」は、通常の経路（競合の判定）を迂回しない

- 最終確認日: 2026-12-17

## 要点

- 読み込み・保存の失敗から回復させるボタンは、失敗したときに通るはずだった通常の経路をもう一度呼ぶ。下位の操作（`reloadFromDisk` など）を直接呼ばない。
- 失敗のバナーが出ている間も利用者は打鍵できる。押した時点の状態（clean / dirty）は、失敗した時点と違うことがある。
- 外部変更の再試行は `documentService.retryExternalChange(path)`。ディスクの現在の版を外部変更の通知として扱い直し、dirty なら競合バナーで「自分の変更を残す / ディスクから再読込」を選ばせる。

## ハマりどころ

- `reloadFromDisk` は dirty でも本文を退避してから置き換える。退避があるので「データは消えない」ように見えるが、利用者は選んでいないのに画面の本文が替わる。競合バナーの明示的な選択を迂回している、と読む。
- 単体テストで「再読み込みで最新本文に更新される」だけを確かめると、clean の経路しか通らない。失敗 → 打鍵 → 再試行の順のテストを置く。

## 根拠

- PR #92（PR #87 のレビュー指摘）、`IMPLEMENTATION-DECISIONS.md` の AUTO-112、G-025
- `src/services/document-service/index.ts::retryExternalChange`、`src/app/App.tsx::retryExternalReload`
