# Ctrl+S と自動保存を切り分ける E2E

- 最終確認日: 2026-12-17

## 要点

1. 入力前に `app.setAutosave(false)` で設定を切り替える。ブラウザでは仮想時計も止め、即時保存を検査する。
2. 編集後、Ctrl+S を送る前に Dirty dot の表示と保存先が元のままであることを確認する。
3. Ctrl+S を送ったら同じ文書を開いたまま、ブラウザではメモリ上の保存先、Windows では実ファイルを直接読む。

## ハマりどころ

Ctrl+S を送らなくても検査が通る場合、待機中の自動保存や文書切替時の保存が成功条件を満たしている可能性がある。
キー送信の行だけを一時的に外し、成功時の検査と、保存失敗の通知を待つ検査が両方とも失敗することを確かめる。

## 根拠

[PR #74](https://github.com/yuya-kobayashi1023/quiet.md/pull/74)、`IMPLEMENTATION-DECISIONS.md::AUTO-100`、`e2e/workspace-and-save.spec.ts::AC-J-4 AC-B-11:`、`e2e-native/file-io.spec.ts::AC-J-4:`
