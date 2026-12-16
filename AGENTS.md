# AGENTS.md — AI実装ルール

> 仕様書そのものではなく、AIエージェントが `.specs/` をどう扱うかを規定する入口。
> **コードを変更する前に読むのはこのファイルだけでよい。** 個別の仕様書は §1 の表で必要な分だけ開く。

## プロジェクト

Quiet — 静かな Markdown エディタ（Tauri 2 + React 19 + TypeScript / CodeMirror 6 / unified・remark）。
ファイル IO は全て Rust 側 command に閉じ、フロントエンドは直接ファイルを触らない。
Windows first、macOS は後追い。UI 文言は日本語。

```bash
npm run check         # 型チェック + vitest（変更後は必須）
npm run dev           # ブラウザで UI だけ確認（IO はメモリ上のフォールバック）
npm run tauri:dev     # デスクトップアプリとして起動
cargo test            # src-tauri/ で実行
```

```text
src/domain/      純粋ロジック（frontmatter / markdown / list-editing / code-fence / recents / workspaces）+ 同居する *.test.ts
src/features/    画面単位（editor / preview / sidebar / shell / search / frontmatter / settings / toc / command-palette）
src/services/    store・native-bridge・document/workspace/settings service
src/ui/          tokens・共通コンポーネント・global.css
src-tauri/src/   commands / filesystem / watcher / settings / launch / shell_integration
.specs/          仕様書（正本）。history/ は履歴で、通常は読まない
```

---

## 開発原則

**機能が増えても、画面は静かなまま。** 新機能を入れるか迷ったら、次の3つで判断する（詳細: `.specs/product/principles.md` §11）。

- (a) ふだんの画面に要素を増やさずに実現できるか（§4 の順で検討する）
- (b) ユーザーの Markdown ファイルの互換性を保てるか
- (c) その機能が壊れても、書いた文章を失わないか

---

## 1. 実装前に読むもの

全部を読まない。**変更対象に対応する行だけ**を開く。迷ったら `product/principles.md` に戻る。

| 変更対象 | 読む |
|---|---|
| 画面・見た目・状態表現 | `ui/ui-spec.md` の該当節、`ui/design-system.md`（色・字・motion）、`ui/interactions.md` |
| 保存 / Rename / Archive / 外部変更 | `domain/file-lifecycle.md`、`domain/document-model.md` |
| Front Matter | `domain/frontmatter.md` |
| Rust 側・IPC・エラー契約 | `architecture/interfaces.md`、`architecture/architecture.md` §2 / §4 |
| ショートカット・OS 統合・多重窓 | `ui/desktop-ux.md` |
| 機能を足す / 削るの是非 | `product/principles.md`、`product/requirements.md`（§5 は Non-goals） |
| 過去の決定の確認 | `product/open-decisions.md`（表と決定のみ）、`decisions/` の該当 ADR |
| 完了判定 | `quality/acceptance-criteria.md` の該当節、`quality/test-strategy.md` |
| バグ修正・ガード（テスト / CI / スクリプト）の追加・棚卸し | §9 / §10、`quality/guards.md`（ガード台帳） |
| 性能・データ保全・a11y の数値 | `quality/non-functional-requirements.md` |
| PR の開き方・引き継ぎ・レビューの残し方、運用の事故 | §11 / §12、`org/issues.md`（組織課題台帳） |

ADR（`decisions/`）は仕様書本文より新しい。矛盾したら ADR が優先する。
検討の経緯が要るときだけ `.specs/history/` を開く。

---

## 2. 未決定事項を推測して実装しない

`[USER DECISION REQUIRED: U-xxx]` が未解決で、その判断が実装結果を変える場合は止まること。

禁止例:

- Archiveの意味が未決定なのに勝手にファイルを移動する
- `title` 変更時に勝手にファイル名を変更する
- 複数ファイル需要を見て勝手にタブを追加する
- UIにない保存ボタンを「分かりやすさのため」に追加する
- 独自の設定項目を追加する

---

## 3. PrototypeとProductionを混同しない

`ui/ui-mockup.html` 等の HTML プロトタイプは、レイアウト・密度・色・状態表現・
マイクロインタラクション・情報の出し方を確認するための **UI参照実装**である。

プロトタイプの `textarea + overlay` 等をそのまま Production へ写すことは要求しない。
Production では、仕様を保ったまま保守性・IME・アクセシビリティ・性能に適した実装を選ぶ。

---

## 4. UI変更の原則

機能追加時に、既存画面へ常設UIを追加する前に次を検討する。

1. 既存の場所で表現できないか
2. Context Menuに置けないか
3. Command Paletteに置けないか
4. Tooltipに置けないか
5. 一時的なPopover / Toastで足りないか
6. Settingsへ逃がせないか

常設UI追加は最後の選択肢とする。設定項目も同じ理由で安易に増やさない。

---

## 5. 操作FB

操作結果は可能な限り操作箇所の近くで返す。

- 編集 → ファイル名右のDirty dot
- 新規作成 → サイドバーに新しい行
- Copy → Copyアイコンを一時的にCheckへ
- Settings変更 → Settings内に一時的なSaved feedback
- Archive → 対象行が移動 + Undo可能なToast

保存失敗・競合・データ消失リスクは静かにしすぎない。

---

## 6. 実装変更の粒度

1つのタスクでは、要求された機能に直接必要な変更へ限定する。
「ついでのリファクタリング」を行う場合は、変更理由が明確・Acceptance Criteriaを変えない・
既存UIを変えない・Diffがレビュー可能な大きさ、を満たすこと。

仕様に書かれていない判断を自分で決めたら、`IMPLEMENTATION-DECISIONS.md` の表に1行足す。
仕様を変える判断をしたら `decisions/` に ADR を足し、影響する仕様書本文も直す。

---

## 7. テスト

完了報告前に `npm run check` を通す。Rust を触ったら `cargo test` も。
対象機能の Acceptance Criteria に対応するテストがあることを確認する。

バグ修正は、1. 失敗を再現するテスト → 2. 修正 → 3. 回帰確認 の順。

純粋ロジックは `src/domain/` に置き、CodeMirror / React への接続と分けてテストする
（`list-editing` と `list-keymap`、`code-fence` と `fence-input` が既存の分け方）。

---

## 8. 禁止事項

- 仕様にないクラウド同期の追加
- 仕様にないTelemetry
- ユーザー確認なしの破壊的ファイル移動
- YAML Front Matterの未知キー消失
- ファイル保存時の無条件な全体再整形
- Line endingの無断変換
- タブUIの追加
- Pure black / pure whiteを基調としたテーマへの変更
- Accent colorの大面積利用
- 全画面を派手にフェードさせる遷移

---

## 9. 再発防止

実装ミスは、直して終わりにしない。**同じ種類のミスを、機械的・決定論的な検証で二度と起こさない。**
人の注意やレビューには頼らない。

- バグ修正では、原因（なぜ起きたか）と、なぜ既存の検証で捕まらなかったかを特定し、
  同じ種類のミスを止めるガード（テスト・型・lint ルール・CI・スクリプト）を足す。
  §7 の「失敗を再現するテスト」がそのまま足りるならそれがガードになる。
- ガードを足す前に `.specs/quality/guards.md`（ガード台帳）を見る。**既存ガードの拡張で済むなら、新設しない。**
  新しいスクリプトや workflow は最後の手段。
- ガードは台帳に登録しないと追加できない。1 ガード 1 項目で、場所・防ぐもの・きっかけ（PR / issue）・意図・
  決定論的か・最終棚卸し日・統合や削除の候補かを書く。書き方は台帳の冒頭。
  台帳と実体のずれは `npm run check:drift`（CI）が検出する。
- 修正 PR の本文には **「原因」「なぜ捕まらなかったか」「追加・拡張したガード」** を書く。
  ガードを足せない（機械で止められない）場合は、その理由を書く。

## 10. ガードの棚卸し

ガードが無駄に増え続けないよう、**毎月 1 日の定期棚卸し（リーダーのオートメーションがワーカーを起動する）と、リリース前の確認（`v0.x.y` を切る PR）**に台帳を見直す。ガードの追加件数では行わない。

1. 重複: 同じミスを複数のガードが止めていないか。重なるものは 1 つへ統合し、台帳の「統合・削除候補」を更新する。
2. 実行時間: CI の所要時間を見て、遅いものを軽い層（単体テスト）へ寄せられないか確かめる。
3. 意図: 「意図」が今の仕様・コードに合うか。守る対象が消えたガード、`予定` のまま 2 回棚卸しを越えたものは削除する。
4. 見直したガードの「最終棚卸し」を今日の日付にする。削除したガードは台帳から消し、PR 本文に理由を書く。

## 11. 作業の見える化

担当（AI エージェント）が利用制限・中断・交代で止まっても、**GitHub だけ見れば進み具合がわかり、別の担当が続きをできる**状態を保つ。
状態を端末やローカルの作業場にだけ置かない。きっかけは `.specs/org/issues.md` の ORG-001〜003。

- **ブランチを切ったら、すぐ draft PR を開く。** 本文に目的と関連 issue / item を書く（`.github/pull_request_template.md`）。
  — 防ぐもの: 進行中の修正に PR も issue も無く、外から存在すら見えないこと（ORG-003）。
- **レビュー結果は必ず PR に残す**（PR のコメント、または `gh pr review --comment`）。端末だけで終わらせない。指摘ゼロでもその旨を書く。
  — 防ぐもの: 独立レビューで見つけた穴が端末にしか無く、担当が止まると消えること（ORG-002）。
- **作業を止めるとき（利用制限・中断・交代を含む）は、PR 本文の「引き継ぎメモ」を更新する:**
  済んだこと / 次の一手 / 詰まっていること / 未コミットの変更の有無（あればどの作業場か）。止まりそうなら先に書く。
  — 防ぐもの: 担当が止まると状況が端末の中に閉じ込められ、誰も続きを始められないこと（ORG-001）。
- **担当とは別に、別の会社の AI で動く控えを決める**（例: Codex 担当なら Claude 系、Claude 担当なら Codex / Gemini 系）。PR 本文の「担当と控え」に書く。
  — 防ぐもの: 同じ会社の利用制限で担当と控えが同時に止まること（ORG-001）。
- `npm run status` で、開いている PR・draft・検査結果・最終更新からの経過時間・引き継ぎメモの記入・PR の無いリモートブランチを 1 画面で見られる（`gh` を呼ぶだけ。CI では実行しない）。
  — 防ぐもの: 状態を知るために各エージェントの端末を見て回ること。

## 12. 組織課題の PDCA

作業の進め方そのもの（コードではないもの）で起きた事故は、`.specs/org/issues.md`（組織課題台帳）に 1 課題 1 項目で残し、
対策と「効いたかを測る数字」を決める。§9 のガードがコードのミスを止めるのに対し、こちらは運用のミスを止める。

- 記入: 事故が起きたら、その場の担当が項目を足す（Plan / Do）。書き方は台帳の冒頭。必須欄は `npm run check:drift` が検査する。
- 見直し: §10 の毎月 1 日の棚卸しで、各項目の数字を測って状態（`対策中` / `効果あり` / `廃止`）と最終確認日を更新する（Check / Act）。
  効かない対策は替え、重複する項目は統合し、役目を終えた項目は削除する。台帳を増やし続けない。
