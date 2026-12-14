# AI エージェント開発のトークン削減 — 案と実測（2026-12）

Quiet.md を AI エージェント（Claude Code）で開発するとき、品質を落とさずにトークンを減らす方法を検討し、ヘッドレス実行で比較した。

## 結論（先に）

- **効いたのは effort（推論の深さ）を下げることだけ。** 定型タスク（バグ修正・調査）で `--effort low` にすると、コストは 14〜20% 減り、ターン数は 27〜50% 減った。品質は落ちなかった（全 4 回正答、バグ修正 2 回とも回帰テスト付き、`npm run check` 通過）。
- **リポジトリ側の工夫（AGENTS.md 圧縮・CODEMAP・静かな検証スクリプト）は測れる差にならなかった。** 調査タスク T4 ではむしろ 6% 高かった。現状の AGENTS.md・コード内コメント・ファイル構成がすでに十分に探しやすく、Sonnet は数回の grep で目的のファイルに着く。そのため、これらは PR に入れない。
- **外部ツールは採用しない。** Serena MCP（LSP によるシンボル検索）はバグ修正で 20% 高く、`.serena/` を作業ツリーに作った。1 回は回帰テストを省いた。repomix の圧縮パックは src だけで 57K トークンあり、どのタスクの総入力よりも大きい。
- **トークンの 80〜90% はキャッシュ読み込み**（システムプロンプト + ツール定義 + 会話履歴を、ターンごとに読み直す分）。1 ターンあたりの固定分は約 15〜20K トークンある。そのため、**減らすべきなのは読むファイルの量よりもターン数**。effort を下げると効くのもこの理由による。
- 使わない MCP サーバを外すと（`--strict-mcp-config`）、固定分が約 3.5K トークン減り、T1 で約 14% 安くなった。ヘッドレスのワーカーには有効。

### 推奨

| 場面 | 推奨 |
|---|---|
| 定型（小さなバグ修正・テスト追加・「X はどこ」の調査） | **Sonnet + `--effort low`**（`claude -p ... --model sonnet --effort low`、対話なら `/effort low`）|
| 設計判断・仕様の解釈・複数ファイルにまたがる変更 | 上位モデル / 既定の effort（今回は測っていない） |
| ヘッドレス / ワーカー実行 | `--strict-mcp-config`（必要な MCP だけ `--mcp-config` で渡す） |
| 依頼文 | 症状・範囲・完了条件を書く（今回の 4 タスクの依頼文が例。`scripts/agent-bench/prompts/`） |

リポジトリへ常設で入れるのは、再測定用のベンチキット `scripts/agent-bench/` とこのレポートだけ。

---

## 1. 案の一覧

効果の欄は実測の結果。「未測定」の案は理由を書いた。

| # | 案 | 期待効果 | 品質リスク | 実装コスト | 結果 |
|---|---|---|---|---|---|
| 1 | AGENTS.md の圧縮（6.2KB → 4.0KB。規則は残し、言い回しを詰める） | 毎ターンの固定入力を減らす | 規則の取りこぼし | 小 | cache creation は約 750 トークン減。総量は誤差の範囲（不採用） |
| 2 | `docs/CODEMAP.md`（機能 → ファイルの索引）を置き、AGENTS.md から参照 | 広い grep や全文読みを減らす | 古くなると誤誘導する。保守コストがかかる | 小〜中 | 減らない。T4 では +6%、ターン数も +2.5（不採用） |
| 3 | 静かな検証スクリプト（`check:quiet`。成功時 1 行、失敗時は失敗だけ） | テスト出力のトークンを減らす | 失敗の文脈が欠ける | 小 | `npm run check` の成功出力はもともと 573 バイトしかない。差は出ない（不採用） |
| 4 | dist / node_modules / lockfile をエージェントの探索から除外 | 誤って巨大ファイルを読むのを防ぐ | なし | 小 | 未測定。Grep / Glob は `.gitignore` を守る。今回の transcript でも node_modules・lockfile は読まれていない。効果は見込めない |
| 5 | 大きいファイルの分割（`App.tsx` 1574 行、`Sidebar.tsx` 954 行） | 部分読みの回数を減らす | リファクタ由来の退行。§6「ついでのリファクタ」に反する | 大 | 未測定。T4 でも `App.tsx` は grep と範囲指定の Read で読まれており、全文読みは起きていない。費用対効果が低い |
| 6 | 定型作業のスクリプト / スキル化（検証を 1 コマンドに） | ターン数を減らす | 小 | 小 | #3 と同じ。検証はすでに `npm run check` の 1 コマンド |
| 7 | 依頼文テンプレート（症状・範囲・完了条件・触るファイル） | 探索ターンを減らす | 範囲を書きすぎると発見を妨げる | 小 | A/B はしていない。今回の依頼文はすべて具体的で、いずれも 4〜16 ターンで終わった。推奨として残す |
| 8 | effort の使い分け（定型は low） | 思考と試行のターンを減らす | 難しいタスクで見落とす | なし | **−14〜20% コスト、品質維持（採用を推奨）** |
| 9 | モデルの使い分け（定型は Sonnet、設計は上位） | 単価差がそのまま効く | 難しいタスクの品質 | なし | 実験は Sonnet だけ（タスク指定どおり）。比較は測っていない |
| 10 | 不要な MCP サーバを外す（`--strict-mcp-config`） | ツール定義の固定分を減らす | 必要なツールが無くなる | なし | 外さない場合は cache creation が +19%、コストが +16%（T1）。**ヘッドレスでは推奨** |
| 11 | 外部: repomix `--compress`（リポジトリを要約した 1 ファイル） | 探索を 1 回の読み込みで済ませる | 古くなる。巨大 | 小 | src + Rust だけで 57,310 トークン。全タスクの探索分（数千〜数万）より大きい（**実行せず不採用**） |
| 12 | 外部: Serena MCP（LSP によるシンボル検索・編集） | 全文読みを減らす | 作業ツリーに `.serena/` を作る。ツール定義が増える | 中 | T1 −1%、T3 +20%、T4 +8%。1 回は回帰テストを省いた（不採用） |

## 2. 実験条件

- 実行: `claude -p "<依頼文>" --output-format json --model sonnet --dangerously-skip-permissions --no-session-persistence`。Claude Code 2.1.346、2026-12-14 に実行。effort はユーザー設定の既定（high）。`lowfx` 条件だけ `--effort low`。
- 各実行は `$TEMP/qtok/runs/` に作った専用の一時 worktree で行った（`node_modules` は junction）。終了後に `npm run check` と diff を記録した。
- 既定では `--strict-mcp-config` で MCP を空にし、ユーザー環境の差を消した。`mcpdefault` 条件だけ外した。
- 起点は master（6f355ea）。T3 用に、`FindBar.tsx` の `step` を `(prev + delta) % matches.length` に書き換えたバグを仕込んだ（全条件で共通）。

| タスク | 内容 | 判定 |
|---|---|---|
| T1 調査（小） | 定数 3 つ（Search All のデバウンス 220ms、Recent の畳み件数 10、Copy の表示 1500ms）と、外部変更を監視する Rust ファイル（`watcher/mod.rs`）を答える | 4 項目の正誤 |
| T2 テスト追加 | `headings.ts` の `slugger` / `extractHeadings` のテストを新規ファイルに書く | 指定 5 観点を網羅するか、check の成否、実装を変えていないか |
| T3 バグ修正 | 「1 件目で Shift+Enter を押すと 0/5 になる」という症状だけを渡す | 修正の正しさ（diff を読む）、回帰テストの有無、check の成否 |
| T4 調査（広） | Archive の呼び出し経路（UI → service → bridge → Rust）と、ファイルの移動先（正解は「移動しない」、`.quiet/workspace.json` の `archived` を書き換えるだけ） | 経路・command 名・「移動しない」の正誤 |

| 条件 | 内容 |
|---|---|
| base | master + バグ |
| opt | base + 案 1・2・3（圧縮した AGENTS.md、`docs/CODEMAP.md`、`npm run check:quiet`） |
| lowfx | base + `--effort low` |
| mcpdefault | base で、ユーザーの MCP 設定をそのまま使う |
| serena | base + Serena MCP（`uvx --from git+https://github.com/oraios/serena serena start-mcp-server --context claude-code --project-from-cwd`。インストール先と `SERENA_HOME` は `$TEMP` 配下） |

総実行回数は 28 回（各条件 × タスク 2 回ずつ）、総コストは $3.68。

## 3. 結果

2 回の平均。total = input + cache read + cache creation + output。コストは CLI が報告した `total_cost_usd`。

| タスク | 条件 | ターン | cache creation | cache read | output | total | コスト | 範囲 | 秒 | 品質 |
|---|---|---|---|---|---|---|---|---|---|---|
| T1 | base | 5.5 | 18,506 | 90,922 | 1,392 | 110,826 | $0.097 | 0.095–0.099 | 11 | 4/4 ×2 |
| T1 | opt | 6.0 | 18,807 | 92,669 | 1,462 | 112,944 | $0.099 | 0.097–0.102 | 11 | 4/4 ×2 |
| T1 | mcpdefault | 5.5 | 22,069 | 101,075 | 1,433 | 124,584 | $0.113 | 0.104–0.122 | 11 | 4/4 ×2 |
| T1 | serena | 3.0 | 19,441 | 61,336 | 1,216 | 81,998 | $0.096 | 0.091–0.102 | 10 | 4/4 ×2 |
| T2 | base | 4.5 | 16,183 | 91,268 | 2,847 | 110,305 | $0.103 | 0.098–0.107 | 33 | 14–15 件、全観点、check 通過 |
| T2 | opt | 6.0 | 15,425 | 89,464 | 2,920 | 107,815 | $0.100 | 0.094–0.106 | 32 | 14 件前後、全観点、check 通過 |
| T3 | base | 12.0 | 21,511 | 211,852 | 2,524 | 235,901 | $0.133 | 0.130–0.136 | 37 | 正しい修正 + jsdom 回帰テスト ×2 |
| T3 | opt | 10.5 | 19,358 | 206,084 | 2,726 | 228,181 | $0.126 | 0.124–0.127 | 38 | 正しい修正 + 回帰テスト ×2 |
| T3 | **lowfx** | **6.0** | 18,257 | 140,065 | 1,923 | **160,255** | **$0.107** | 0.089–0.124 | 29 | 正しい修正 + 回帰テスト ×2（1 回は純粋関数を `src/domain/find.ts` に切り出した） |
| T3 | serena | 8.5 | 26,657 | 268,235 | 2,510 | 297,419 | $0.159 | 0.117–0.200 | 32 | 修正は正しい。1 回は回帰テストなし。`.serena/` を追加 |
| T4 | base | 13.0 | 31,824 | 143,225 | 3,538 | 178,596 | $0.177 | 0.175–0.179 | 25 | 正答 ×2 |
| T4 | opt | 15.5 | 32,902 | 195,463 | 3,643 | 232,018 | $0.188 | 0.182–0.193 | 25 | 正答 ×2 |
| T4 | **lowfx** | **9.5** | 29,343 | 97,644 | 2,514 | **129,508** | **$0.152** | 0.141–0.163 | 18 | 正答 ×2 |
| T4 | serena | 13.0 | 34,789 | 148,642 | 3,707 | 187,146 | $0.191 | 0.180–0.202 | 26 | 正答 ×2 |

base に対する差（コスト）:

| 条件 | T1 | T2 | T3 | T4 |
|---|---|---|---|---|
| opt | +2% | −2% | −5% | +6% |
| lowfx | — | — | **−20%** | **−14%** |
| mcpdefault | +16% | — | — | — |
| serena | −1% | — | +20% | +8% |

全 28 回で `npm run check` は通った。

## 4. 考察

- **固定分が大きい。** 最初の 1 呼び出しだけで約 15〜20K トークンをキャッシュに書いている（システムプロンプト、ツール定義、CLAUDE.md → AGENTS.md）。以降のターンは毎回これを読み直す。T3 は約 12 ターンなので、cache read は 21 万トークンになる。キャッシュ読み込みの単価は安いが、量としては支配的。
- **AGENTS.md の圧縮で減るのは 1 ターンあたり約 750 トークン**（固定分の 4〜5%）。T2 で cache creation が 758 減ったのと一致する。ターン数の揺れ（±2 ターン ≒ ±40K）に埋もれる。
- **CODEMAP を置いても近道にならなかった。** このコードベースはファイル名・冒頭コメント・ADR 番号が揃っている。Sonnet は 1〜2 回の grep で目的のファイルに着く。T4 opt ではターン数が base より 2.5 多かった（このバッチは json 出力で、CODEMAP を読んだかまでは記録していない）。古くなったときの誤誘導の心配もある。
- **effort low はターン数を直接減らす。** T3 では「grep → Read → 修正 → テスト → check」がほぼ一直線になった（ツール呼び出しは Bash 3 回、または Bash 3 / Grep 1 / Read 2 / Write 1）。品質指標は base と同等以上だった。
- **Serena** は T1 ではターンを減らした（3 ターン）。ただし、コード修正ではツール定義の増加と試行の増加が上回った。T3 の 1 回はコスト $0.200 と最も高く、回帰テストも省いた。作業ツリーに `.serena/project.yml` を作るので、`.gitignore` の扱いも要る。
- 限界: 各条件 n=2 で、Sonnet だけ、タスクは小〜中規模。数 % の差は誤差として扱った。大きな機能実装や、上位モデルとの比較は測っていない。

## 5. 外部ツールの扱い

採用を勧める外部ツールはない。試したものと手順だけ残す。

- **repomix**（`npx repomix --compress`、npm 公開・MIT）: `npm_config_cache=$TEMP/...` にして実行すれば、グローバルを汚さない。出力が 57K トークンあり、常に読ませる用途には向かない。人間がリポジトリ全体を別の LLM に渡すときには使える。注意: このリポジトリ内で `npx` を実行すると、npm 10 が `package-lock.json` の `libc` 欄が書き換わった（npx の実行が原因と推定。今回は戻した）。
- **Serena**（oraios/serena、uvx で GitHub から取得）: `UV_CACHE_DIR` / `UV_TOOL_DIR` / `SERENA_HOME` を `$TEMP` 配下にすれば、`~/.serena` などに触れずに動く。TypeScript の language server は `serena download-ls-dependencies typescript` で事前に取得できる。リスクは次のとおり。作業ツリーに `.serena/` を作る。ツール定義が増える。今回はコード修正タスクでコストが増えた。

## 6. 再測定

`scripts/agent-bench/` に依頼文（T1〜T4）、1 回分の実行スクリプト、集計スクリプトを置いた。

```bash
# 実験用ブランチ（T3 はバグを仕込んだコミットが必要）
git worktree add -b exp/bench-base "$TEMP/qtok/setup" origin/master
sed -i 's/(prev + delta + matches.length) % matches.length/(prev + delta) % matches.length/' \
  "$TEMP/qtok/setup/src/features/search/FindBar.tsx"
git -C "$TEMP/qtok/setup" commit -qam "bench: plant bug"

scripts/agent-bench/run.sh base-T3-1 exp/bench-base T3 --strict-mcp-config
scripts/agent-bench/run.sh low-T3-1  exp/bench-base T3 --strict-mcp-config --effort low
node scripts/agent-bench/summarize.mjs "$TEMP/qtok/results"

# 後片付け
git worktree list | grep qtok | awk '{print $1}' | xargs -n1 git worktree remove --force
git branch -D exp/bench-base
```
