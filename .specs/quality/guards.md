# ガード台帳

再発防止のために置いた、機械的・決定論的な検証（テスト・型・CI・スクリプト）の一覧。
**1 ガード 1 項目。** 台帳に載せずにガードを足さない。運用ルールと棚卸しの手順は `AGENTS.md` §9。

台帳と実体のずれは `npm run check:drift`（`scripts/check-drift.mjs`）が CI で検出する。

## 書き方（check-drift が読む）

各項目は `### G-NNN 名前` の見出しと、次の箇条書きで書く。項目の名前は変えてよいが、見出しの形と下のキーは変えない。

| キー | 内容 |
|---|---|
| 種類 | `CI` / `テスト` / `型` / `スクリプト` / `設定` |
| 状態 | `有効` または `予定`。予定はまだ実体が無い（場所の存在確認をしない） |
| 場所 | 実体。バッククォートで囲み、複数ならカンマで区切る（下の記法） |
| 防ぐもの | 何が起きるのを止めるか |
| きっかけ | PR・issue・事故。最初から入っていたものは「初期実装」と書く |
| 意図 | なぜ要るか。消してよい条件も書く |
| 決定論的 | `はい` / `いいえ`（時刻・乱数・外部サービス・実機に左右されるか） |
| 最終棚卸し | `YYYY-MM-DD` |
| 統合・削除候補 | `なし`、または候補にする理由と相手 |

場所の記法（バッククォート内）:

- `path/to/file` … ファイルかディレクトリが存在する
- `path/to/file::文字列` … ファイルがあり、その文字列を含む（テスト名や設定キーの確認。リネームを検出する）
  - Vitest・Playwright のテストファイルでは、コメントではなくテスト名の一部を指定する（G-040）
- `.github/workflows/x.yml#job` … ワークフローにその job がある
- `npm run NAME` … `package.json` の scripts にある
- `cargo test` のように `cargo` で始まるコマンドは実行環境が要るので、存在確認だけ省く
- 状態が `予定` の項目は `` `(なし)` `` と書いてよい

check-drift が確かめること: 必須キーの有無、ID の重複、日付の形式、場所の存在、
`scripts/` の直下の全エントリと `.github/workflows/` の全 job が台帳に載っていること
（載せないものは末尾の「ガードではないもの」へ理由つきで書く）。
テストファイルは数が多いので逆方向（台帳に無いテストの検出）は見ない。テストを足すこと自体は台帳の対象外で、
**バグの再発防止として足したテスト**だけを登録する。

---

## 有効なガード

### G-001 型チェックと単体テスト（npm run check）
- 種類: CI
- 状態: 有効
- 場所: `.github/workflows/ci.yml#frontend`, `npm run check`, `vitest.config.ts`
- 防ぐもの: 型の破れ、`src/` の単体テスト（`*.test.ts(x)`）が示す仕様からの退行。PR をマージ前に止める
- きっかけ: PR #34（PR 用 CI の導入）
- 意図: 仕様の変更はほぼここで捕まる基本のガード。外してはならない。単体テストの追加は、再発防止なら個別の項目（G-008 など）で登録する
- 決定論的: はい
- 最終棚卸し: 2026-12-24
- 統合・削除候補: なし

### G-002 Rust のテスト（cargo test）
- 種類: CI
- 状態: 有効
- 場所: `.github/workflows/ci.yml#rust`, `cargo test`, `src-tauri/Cargo.lock`
- 防ぐもの: ファイル IO・watcher・設定・起動引数など Rust 側の退行。`--locked` で Cargo.lock の未更新も止める。Windows で回すのは Windows first のため
- きっかけ: PR #34
- 意図: Rust 側の挙動（原子的な保存・パスの正規化など）の唯一の自動検証。`#[cfg(test)]` が `src-tauri/src/` の 16 ファイルにある
- 決定論的: はい
- 最終棚卸し: 2026-12-24
- 統合・削除候補: なし（release.yml 側の同じ検証は G-011 で別に持つ）

### G-003 ドリフト検出（check-drift）
- 種類: スクリプト
- 状態: 有効
- 場所: `scripts/check-drift.mjs`, `scripts/check-drift.mjs::通知の統一ルール（ADR-036 §3）`, `npm run check:drift`, `.github/workflows/ci.yml#frontend`, `scripts/bump-version.mjs`, `.specs/quality/acceptance-criteria.md`, `scripts/test-exceptions.json`, `scripts/notification-exceptions.json`
- 監査 7・8 での拡張: package-lock.json は最上位と `packages[""]` の両方を見る。テストの無効化を AST（JS/TS）と属性の字句解析（Rust）で検出する: `skip` / `only` / `todo` / `fixme` / `skipIf` / `runIf` / `fails` / `fail` の呼び出しと取り出し（`ctx.skip()`・`testInfo.fixme()`・別名・`extend` した test を含む）、options の許可外キー（`{ skip: true }` など。許すのは timeout / retry / repeats / concurrent / sequential / tag / annotation だけ）と静的に読めない options、条件つきの登録（if・三項・`&&`）、本体の途中の return、空本体・本体なし・空の `each`、Rust の `#[ignore]`・`cfg_attr(…, ignore)`・テストや所属 mod に付いた `cfg(test)` 以外の cfg・`Ok(())` だけの本体・Cargo.toml の `test = false` など。必須の npm script（check・test ほか）は中身ごと固定し pre/post フックも禁じる。vitest.config.ts と Playwright 設定は許可したキーだけを認め、include と testDir を固定する。CI・E2E・Release の必須 run の順序・実行条件・shell を照合する（回帰テストは G-040）
- ADR-036 §3 での拡張: `src/`（`*.test.ts(x)` を除く）を `parseSync` AST で走査し、(1) `alert` / `confirm` / `prompt` 呼び出し禁止、(2) `showToast` の静的オブジェクトリテラル 1 引数・静的文字列 `urgency` 必須化（`info_only` / `legacy_info_only` は全面禁止）、(3) `direct_response_exception` の固定 2 箇所許可リスト（`src/features/preview/PrintSheet.tsx` の `notifyPdfDone`・`src/app/AppCommandPalette.tsx` の `showReadingTime`。PR #95 で Entry JS を軽くするため App.tsx から遅延読み込みのモジュールへ移した）、(4) `scripts/notification-exceptions.json` が空配列 `[]` であることの強制（再追加禁止）、(5) `actions` の無い `action_required` の通常完了経路への配置禁止、(6) 許可一覧外ファイルでの `role="alert"` / `role="status"` / `aria-live` / `<dialog>` 無断新設禁止、を検査する（回帰テストは G-040）。PR #92（#87 のレビュー指摘）で、(5) を if / else・三項の条件の向き（真で失敗か偽で失敗か）で判定し直して else 節・`if (!(...))` の任意分岐・`if (error) return` 後の成功経路・`.then(成功).catch()` を通さないようにし、(7) `showToast` の別名（代入・分割代入・配列リテラル・デフォルト値・別キーのプロパティ・`call`/`apply`/`bind`・`ShowToast` 型の別名）と非 null 表明/括弧/型アサーション経由の呼び出し、および `setToast` の直呼び・持ち出しの禁止、(8) スプレッド属性や変数経由のオブジェクトの `role` / `aria-live` の検出、を足した。インラインエラーの `role="alert"`（ADR-036 §2.2(B)）は、ファイル全体ではなく「ファイル＋静的 className」の要素単位の許可一覧（`.title-error`・`.metadata-error`）で許す。issue #107（PR #94 の独立レビュー）で、(9) `data_risk_supplement` の固定 2 箇所許可リスト（`src/app/App.tsx` の `handleProblem`・`src/features/shell/use-document-close.tsx` の `closeDocument`。1 箇所 1 回）、(10) `action_required` の `actions` は、ラベルと中身のある `onClick` を持つオブジェクトだけを数えること、(11) 計算した名前（連結・テンプレート・同じファイルの `const`）の `showToast` を畳んで同じ検査にかけること、(12) `Reflect.apply` などメソッドへの `showToast` の受け渡し（許可した 2 つの遅延モジュール関数を除く）と、名前を文字列で渡す取り出し、`urgency` 付きの引数で `showToast` 以外を呼ぶことの禁止、を足した。PR #121（PR #119 の後続）で、個々の抜け道を並べる形から置ける位置を絞る形へ寄せた: (13) 実行時に決まる名前で取り出した関数の呼び出し（`deps[name](request)`・変数に入れてから呼ぶ・`.call` / `.apply` / `.bind`・条件式・`Object.values(deps)[0](…)`）と、実行時に決まる名前の分割代入、`Reflect`（`globalThis.Reflect` などグローバル経由を含む）の使用を禁止。変数は参照が指す宣言ごとに追い、単純な別名・代入・条件式をまたいで見る（別のスコープの同名とは混ぜない）、(14) `showToast` を値として置けるのは、呼び出し・React Hook の依存配列・同じ名前での受け渡し（プロパティ・JSX 属性・フィールド）・許可した 3 関数（`notifyPdfDone`・`savePastedImage`・`useDocumentClose`）の引数だけ（戻り値・条件式・別名の JSX 属性・`new` の引数などは不可）、(15) `ShowToast` 型は `showToast` という名前にだけ付け、`Toast` / `ToastState` は `App.tsx` の `[toast, setToast]` と `<Toast toast={toast}>` だけで使う（別名・まとめての import・再公開・部品を値として渡す形も不可）。`<Toast>` は `App` の return の JSX に直接 1 つだけ（複製・繰り返しは不可。U-026 の同時表示 1 件）、(16) `onClick: noop` やラベルの `const` も中身まで見る。`const` の値もスコープごとに引き、引数で隠された同名とは取り違えない。**守っていない範囲**: 関数の戻り値や反復で取り出す形（`pick(deps, name)(request)`・`deps.get(name)(request)`・`for (const f of Object.values(deps)) f(request)`）、取り出した値を別の関数に渡して呼ぶ形、配列やオブジェクトに入れてから取り出す形（`const [send] = [deps[name]]`）、`role` も `aria-live` も付けない自作の表示。止めるには値の流れか型の解析が要り、名前だけで禁じると普通の高階関数・`Map`・反復まで止まる。どれも偶然には書かない形なので、レビューで見る
- 例外: テスト無効化の正当な例外は `scripts/test-exceptions.json` に `{ file, rule, target, why }` で書く（why の無い例外と使われなくなった例外は誤り）。ADR-036 の移行用 `scripts/notification-exceptions.json` は 13 件移行完了により `[]` で固定し、例外の再追加を禁止する
- 防ぐもの: ADR 番号の重複（ファイル名と見出し）、バージョン表記の不一致（README / package.json / package-lock.json / tauri.conf.json / Cargo.toml / Cargo.lock）、Node のメジャー版の不一致（.nvmrc / engines / workflow の node-version）、台帳と実体のずれ（G-003 自身が台帳を読む）、受け入れ基準とテストのずれ（各項目の ID の形と重複、状態の書き忘れ、`[x]` の根拠のテストの実在、E2E の根拠のテスト名にその ID が入っていること、テスト名の AC ID が実在する項目を指すこと）、ADR-036 の通知統一ルール違反（過剰 Toast の追加、動的 urgency によるすり抜け、明示例外の無断増加、ブラウザ標準ダイアログや別製通知 UI の無断新設、移行例外の消し忘れ）。`bump-version.mjs` は書き込み後に同じ check-drift を実行し、ずれが残れば失敗する（bump の対象漏れをリリース前に止める）
- きっかけ: PR #34（ADR 重複と README のバージョン表記）、PR #41（Node 指定）、PR #44（bump-version が README を更新せず check:drift が落ちた。README を対象に加え、bump 後の実行を追加）。台帳との照合は本台帳の導入 PR（#43）。受け入れ基準の照合は PR #57（項目の途中挿入で番号がずれ、E2E のテスト名の B・D 節の ID が別の項目を指していた。チェックボックスも全項目が空のまま放置されていた）。通知の統一ルール AST 検査は ADR-036（PR #87）、その抜け道の封鎖は PR #87 のレビュー指摘（PR #92）
- 意図: 人が手で揃えていてずれやすい表記や静かな通知ルールを機械で揃える。新しい「手で揃える表記」や AST 静的検査はここへ足し、別スクリプトを増やさない。受け入れ基準の `[x]` は「自動テストの根拠がある」ことだけを意味させ、テストが消えたりリネームされたら CI で止める
- 決定論的: はい
- 最終棚卸し: 2026-12-24
- 統合・削除候補: なし

### G-004 TypeScript の厳格設定
- 種類: 型
- 状態: 有効
- 場所: `tsconfig.json::noUncheckedIndexedAccess`, `tsconfig.json::noUnusedLocals`, `tsconfig.json::verbatimModuleSyntax`, `src/ui/components/Banner.tsx::export type ToastUrgency`, `src/ui/components/Banner.tsx::export interface ToastRequest`
- 防ぐもの: 配列・索引アクセスの undefined 見落とし、未使用の変数と引数、型 import の混在、switch の fallthrough、および `showToast` への文字列 1 引数呼び出しや未許可の緊急度（一般的な `info_only` や単独 `data_risk`）の混入（ADR-036 §3.1）
- きっかけ: 初期実装、PR #87（ADR-036 §3.1 の `ToastUrgency` / `ToastRequest` / `ShowToast` 型強制）
- 意図: 型で止められるミスは型で止める。G-001 の `npm run typecheck` が実行する。設定を緩める変更は理由を ADR か IMPLEMENTATION-DECISIONS.md に残す。移行用 `LegacyToastUrgency` は 13 件移行完了に伴い削除済み
- 決定論的: はい
- 最終棚卸し: 2026-12-24
- 統合・削除候補: なし

### G-005 E2E（ブラウザ版）
- 種類: CI
- 状態: 有効
- 場所: `.github/workflows/e2e.yml#web`, `npm run e2e`, `playwright.config.ts::forbidOnly`, `e2e/`, `scripts/check-drift.mjs::ブラウザ E2E の決定論性と差分計算の Worker 退避`, `src/features/compare/compute-compare.test.ts::AC-T-13: 差分計算の Worker 実行とキャンセル（computeCompare）`, `e2e/compare-view.spec.ts::AC-T-13: 5 MB の差分は Worker で計算し、結果を受け取る前に閉じて編集へ戻れる`, `e2e/command-palette.spec.ts::AC-C-27:`, `src/ui/components/Banner.test.tsx::表示中に再描画が続いても数え直さない`
- 防ぐもの: Toast が表示中の再描画（自動保存など）のたびに 3 秒 / 6 秒を数え直して長く残ること（U-026。E2E は時計を止めて 2999 ms で残り 3000 ms で消えることを、単体テストは 3 秒と 6 秒の両方を見る。PR #121）。UI の流れ（開く・保存・検索・Front Matter・表示モードなど）の退行。`forbidOnly` で `test.only` の混入（他のテストが黙って飛ぶこと）を CI で止める。テスト名の先頭に AC-ID を付ける規約で仕様との対応を保つ。`check-drift`（§10）で `e2e/` での壁時計・固定タイマー依存（`waitForTimeout` / `performance.now` / `Date.now` / `setInterval` / `setTimeout`）、約 2 秒で消える静かな通知（`srStatus` / `statusCue`）を同じテストで先に時計を止めずに確かめること、`toHaveCount` の `timeout` を延ばして消えるのを実時間で待つことと、`src/` 本体（定義元と `compare-worker.ts` 以外）からの重い差分関数（`computeConflictDiff` / `buildCompareModel` / `runCompareJob`。`runCompareJob` は Worker が使えないときに使う `compute-compare.ts` だけ例外）の直接の import・呼び出し、`compute-compare.ts` の module Worker 起動の記述の欠落を静的に止める（別名・文字列で渡すコードなどの回り道と `e2e-native/` は対象外）。AC-T-13 は、単体テスト（Worker への委譲・StrictMode の二重送信抑止・abort 時の `terminate` と回復）と、実ブラウザ E2E（実 Worker で 5 MB の差分を計算すること・結果を受け取る前に `Esc` で閉じて編集へ戻れること）で確かめる。**守っていない範囲**: 計算中に UI thread が止まらないこと（応答の遅れ）は自動では検査しない。`compute-compare.ts` の外（`CompareView` など）にメインスレッドを繰り返し止める処理が入っても、E2E は通る（PR #101 の独立レビューで、200ms ずつ止め続ける退行が 3/3 通過した）。時間のしきい値が要り、共有ランナーで揺れるため置いていない
- きっかけ: PR #36、run 49979396688 att.1（`AC-T-13` が共有 2-vCPU ランナー × 4 workers 下の `lazy()` 読み込み・StrictMode 二重 `postMessage` で壁時計 `setInterval(16)` 遅延 `172.5ms` 超過により失敗し再実行で通過）、AC-T-13 E2E の `page.on("worker")` 件数検査が非同期イベントの到着前に数えて時々落ちた件（手元 2/20 失敗。terminate 前と完了後に `expect.poll` で待つ形へ直し 30/30 通過）、issue #107（2 秒で消える通知の確認が、遅いランナーでは消えた後になる）
- 意図: 単体テストでは見えない、実ブラウザ上の画面の振る舞いの検証。IO はメモリ上のフォールバックなので、ディスクに残る結果は G-006 が見る。共有ランナーの CPU 揺らぎで落ちる壁時計タイマー検査を構造・因果順序検査へ置き換え、再発を AST ガードで止める
- 決定論的: はい（固定時間の待ち・壁時計タイマーを `check-drift` で禁止し、時間は Playwright の clock または因果順序で検証する。test-strategy.md §12）
- 最終棚卸し: 2026-12-24
- 統合・削除候補: なし

### G-006 E2E（実アプリ・実ファイル IO）
- 種類: CI
- 状態: 有効
- 場所: `.github/workflows/e2e.yml#native`, `npm run e2e:native`, `playwright.native.config.ts::forbidOnly`, `e2e-native/`, `e2e-native/ime-autosave.spec.ts::AC-C-2 AC-J-3 AC-J-9 AC-J-10: 先行追記 A の自動保存が IME 変換中（700ms 超）に完了し、確定「漢字」後の最終バイト列（BOM・CRLF）が一致する`, `e2e-native/ime-autosave.spec.ts::AC-C-2 AC-J-3 AC-J-9 AC-J-10: 先行追記 A の自動保存が IME 変換中（700ms 超）に完了し、取消後は A のバイト列のまま差分が残らない`, `e2e-native/ime-autosave.spec.ts::AC-Q-9 AC-C-2 AC-J-3 AC-J-9 AC-J-10: 変換中の F8・F9・Enter でモード切替や余分な改行が起きず`
- 防ぐもの: ディスク上の結果の退行（CRLF と BOM の保持、自動保存、IME 変換が自動保存 700ms をまたぐ場合の先行追記保存・確定/取消後の最終バイト列と BOM・CRLF 保持、外部変更の読み直しと競合、Rename、Archive）。watcher のパス形式の違いによる外部変更の取りこぼしもここで見つけた
- きっかけ: PR #36（watcher のパス形式の不具合を、メモリ IO では再現できず実アプリで見つけた）、issue #80（IME 変換をまたぐ自動保存の確定・取消と BOM・CRLF 最終バイト列の固定）
- 意図: メモリ上のフォールバックでは確かめられない「書き込まれた中身」を確かめる。Windows の WebView2 が要るので実行は遅い（job 上限 45 分）。**合成 CDP と実機 Microsoft IME の境界**: CDP（`Input.imeSetComposition` / `Input.insertText`）が保証するのは、WebView2 + Rust 実ファイル IO を通じた先行自動保存の分離・確定/取消の反映・BOM/CRLF/UTF-8 バイト列一致まで。OS の Microsoft IME が生成する実変換候補・F8/F9 の半角カナ/全角英数変換・Enter 確定時の実イベント順序（`keydown` と `compositionend` の揺らぎ）は CDP で再現できないため、Windows 実機確認（`test-strategy.md` §5）で補う
- 決定論的: はい（ただし実機・WebView2 に依存するので、まれに環境起因で落ちうる）
- 最終棚卸し: 2026-12-24
- 統合・削除候補: なし（実行時間が棚卸しの基準を超えたら、G-005 との重複を見直す）

### G-007 外部変更を上書きしない E2E（データ消失）
- 種類: テスト
- 状態: 有効
- 場所: `e2e/external-reload.spec.ts::AC-K-2 AC-K-7: 外部変更で読み直しても`, `e2e-native/file-io.spec.ts::AC-K-2 AC-K-7: 外で書き換わって読み直しても`
- 防ぐもの: 外部変更で読み直したあと、古い本文から作った入力が外部変更を上書きして書き込みを失うこと。読み直し後の次の入力が、読み直した本文に足されることを確かめる（ブラウザ版は保存内容も、実アプリはディスクの中身も見る）
- きっかけ: PR #36（Editor へ本文を流し込む経路を持たず `loadId` で作り直す形にして、この上書きを直した。ADR-033 の背景）
- 意図: データ消失は仕様の最優先（principles §11(c)）。in-place reload のような別の読み直し方式へ変えたとき、真っ先に落ちるべきテスト。消してよい条件は無い
- 決定論的: はい
- 最終棚卸し: 2026-12-24
- 統合・削除候補: なし

### G-008 読み直しでカーソル・選択・スクロールを保つテスト
- 種類: テスト
- 状態: 有効
- 場所: `e2e/external-reload.spec.ts::AC-K-7: 選択範囲を保ち`, `e2e/external-reload.spec.ts::AC-K-7: 読み直しの前後で Editor のスクロール位置を保つ`, `e2e/external-reload.spec.ts::AC-K-7: 本文が短くなって`, `src/domain/document/reload-position.test.ts`, `src/features/editor/reload-carry.test.ts`, `e2e-native/file-io.spec.ts::AC-K-2 AC-K-7`
- 防ぐもの: 外部変更・競合解消の読み直しのあとにカーソル・選択・スクロール位置を失うこと、本文が短くなったときに位置がはみ出すこと
- きっかけ: PR #39（ADR-033）
- 意図: 位置の写し方（純粋ロジック）と、Editor への引き継ぎ（接続）と、実際の画面（E2E）を 3 層で持つ。G-007 と同じ spec ファイルにあるが、守るものが違う（消失 / 位置）
- 決定論的: はい
- 最終棚卸し: 2026-12-24
- 統合・削除候補: なし（AC-K-7 の E2E が実行時間を押し上げるなら、純粋ロジックの単体テストへ寄せて E2E を減らす余地あり）

### G-009 非同期イベント購読のリークのテスト
- 種類: テスト
- 状態: 有効
- 場所: `src/app/App.test.tsx::購読の Promise が解決する前に unmount されても`, `src/app/App.test.tsx::StrictMode の再マウントで初回の購読がリークせず`
- 防ぐもの: `onFileChange` などの購読の Promise が解決する前に cleanup が走ったとき、解除関数が呼ばれずに購読が残り、イベントが二重に発火すること（StrictMode の再マウントで顕在化）
- きっかけ: PR #40
- 範囲: PR #40 で、App 以外の Promise 型購読（`WindowControls.tsx` の `onWindowMaximizeChange`、`use-document-close.tsx` の `onWindowClose`）も実装は対応済み。ただしリークを固定するテストがあるのは App のみで、この 2 箇所にはまだ無い
- 意図: 同じパターン（Promise で返る解除関数を useEffect で扱う）の購読を、片方だけ直す事故を止める。
- 決定論的: はい
- 最終棚卸し: 2026-12-24
- 統合・削除候補: なし

### G-010 バンドルサイズの上限
- 種類: スクリプト
- 状態: 有効
- 場所: `scripts/check-bundle-size.mjs`, `npm run check:bundle`, `.github/workflows/ci.yml#frontend`
- 防ぐもの: 本番バンドルの肥大化。`dist/` の Entry JS・初期 JS 合計・初期 CSS・最大 JS チャンクの raw バイトが上限を超えたら、原因チャンクを出して CI を落とす（`npm run build` のあとに実行）。Entry JS は entry script に、modulepreload される app のチャンク（`vite.config.ts` の `codeSplitting.groups` の vendor と rolldown-runtime 以外）を足した「起動時に読むアプリ自身のコード」で測る。Rolldown が起動時と遅延チャンクで共有するモジュール（`errors.ts` など）を entry から別チャンクへ出すと、entry script だけでは起動時のコードが減っていないのに数字だけが下がるため（PR #95）
- きっかけ: PR #35（チャンク分割とファビコンの修正。サイズの上限もチェックも入れていなかった）と、v0.1.9 のバンドル監査を受けた PR #42（上限チェックの導入）。PR #95（Entry JS が上限 112 kB まで 0.1 kB を切り、遅延読み込みで 98.6 kB へ下げて上限を 110 kB に戻した）
- 意図: 上限は v0.1.9 の実測値（Entry JS 96.55 kB / 初期 JS 829.40 kB / 初期 CSS 27.86 kB / 最大チャンク 338.82 kB）に約 11〜16% の余裕を足した値（`BUDGETS`。Entry JS 110 kB（+13.9%。#76 の修正後に 111.47 kB で超えたため一度 112 kB に上げたが、PR #95 で起動時に要らない画面と操作を遅延読み込みへ移し、実測 98.6 kB（上限の 89.6%）にして 110 kB に戻した。規則は `docs/knowledge/lazy-loading-entry-budget.md`）/ 初期 JS 920 kB（+10.9%）/ 初期 CSS 32 kB（+14.8%）/ 最大チャンク 385 kB（+13.6%））。判定は圧縮実装で揺れない raw バイトで行う。依存の追加などで正当に超える場合は、理由を PR に書いて `BUDGETS` を上げる。消してよい条件は無い
- 決定論的: はい
- 最終棚卸し: 2026-12-24
- 統合・削除候補: なし

### G-011 版確定後のリリース前検査
- 種類: CI
- 状態: 有効
- 場所: `.github/workflows/release.yml#release`, `scripts/release-artifact.test.mjs::release.yml は空にしてビルドし、記録した exe だけを照合の直後に公開する`, `scripts/release-artifact.test.mjs::release.yml は tag の ref を明示して push し`
- 防ぐもの: テストを通していない内容を、手動実行のリリースでそのままビルド・配布すること（release は任意のブランチで実行できる）。検査の後に作った exe が、G-013 の記録・照合を通らずに公開されること。同じ版を並行に実行したとき、別の実行が別の commit に打った tag へ exe を添えること
- きっかけ: release.yml の導入（9b25674）、監査 8（AUTO-090）、監査 9（#81）、PR #120 の独立レビュー（並行実行の tag、順序の検査漏れ）
- 意図: 同版指定・dry_run を含め、版確定後に型・単体テスト、Lint、drift、build・bundle、Rust テストと Clippy（いずれも --locked）、ブラウザ・実アプリ E2E を通してからインストーラを作る。必須ステップは G-040 で PR と照合する。ビルドから公開までの順序（空にする → ビルド → 記録 → 照合 → tag → 照合して公開）は release-artifact のテストが release.yml を読んで固定し、tag と公開を dry_run で動かさない条件も見る。tag は ref を明示して push し（ブランチも送るときは `--atomic`）、リモートに同名の tag があれば拒否されて公開前に止まる。インストーラの実際の更新・起動はここでは確かめない（`docs/nsis-upgrade-check.md` の手動確認）
- 決定論的: はい（実アプリは G-006 と同じく実機・WebView2 に依存する）
- 最終棚卸し: 2026-12-24
- 統合・削除候補: G-001 / G-002 と実行内容が重なる。release は任意のブランチで実行できるため、2026-12-24 の棚卸しでは残した。PR で必ず通ったコミットだけを release できる運用にするなら、削除を検討する

### G-012 リリースのタグ重複の確認
- 種類: CI
- 状態: 有効
- 場所: `.github/workflows/release.yml::タグの重複を確認`
- 防ぐもの: すでにあるバージョンのタグを打ち直して、公開済みのリリースを壊すこと
- きっかけ: 初期実装（release.yml の導入時）
- 意図: バージョンを上げた直後・commit と tag の前に止める。`bump` の指定を間違えても公開物は変わらない
- 決定論的: はい
- 最終棚卸し: 2026-12-24
- 統合・削除候補: なし

### G-013 公開するインストーラを、今回作って記録した 1 本に限る
- 種類: スクリプト
- 状態: 有効
- 場所: `scripts/release-artifact.mjs`, `scripts/release-artifact.test.mjs`, `scripts/release-artifact.test.mjs::古い成果物が混じっていたら record で止め`, `scripts/release-artifact.test.mjs::exe が 0 本なら`, `scripts/release-artifact.test.mjs::1 本でも今回の版でなければ`, `scripts/release-artifact.test.mjs::記録した後に中身が変わったら verify で止める`, `scripts/release-artifact.test.mjs::記録した値が渡っていなければ`
- 防ぐもの: キャッシュした `target/` に残る前回のインストーラ（同じ版名のものを含む）を、今回の成果物として公開すること。記録した後に差し替わった・作り直された exe を公開すること
- きっかけ: PR #6（前回のインストーラが添付された不具合）、監査 9（#81。版名で選ぶだけでは、同じ版の古い exe を見分けられない）
- 意図: ビルドの直前に出力先を空にし、直後に exe が今回の版の 1 本だけか確かめて SHA-256 を記録する（Actions の Summary にも残し、手動の更新確認と照合できるようにする）。tag の push 前と公開の直前に照合し、違えば止める。守るのは 1 回の実行の中だけで、dry-run と本番は別のビルドなので互いの同一性は保証しない。検証済みの exe をそのまま公開する運用に変えたら見直す
- 決定論的: はい
- 最終棚卸し: 2026-12-24
- 統合・削除候補: なし

### G-014 保存・外部変更の競合を扱うサービスの単体テスト
- 種類: テスト
- 状態: 有効
- 場所: `src/services/document-service/document-service.test.ts::AC-K: 外部変更の読込中に編集したら競合にし`, `src/services/document-service/document-service.test.ts::AC-K: 遅れて返った外部変更を別の文書へ流し込まない`, `src/services/document-service/document-service.test.ts::AC-K: 外部削除後に追記しても自動保存や Ctrl+S で復活させない`, `src/services/document-service/document-service.test.ts::AC-K: 外部版を取得できないときは無条件上書きしない`, `src/services/document-service/document-service.test.ts::AC-K: IME 未同期入力（markPendingEdit）中は外部変更で自動再読込せず競合にし、取消時は clean に戻る`, `src/services/document-service/document-service.test.ts::AC-K: 通常編集の先行自動保存が完了した後に変換を取り消しても clean に戻り、外部変更で誤競合しない`, `src/services/document-service/recovery.test.ts::AC-O-1 AC-K-3: 復元中の競合後に未通知の外部版`, `src/services/document-service/recovery.test.ts::AC-O-1 AC-K-3: 同じ外部版の重複通知`, `src-tauri/src/commands/document.rs::fn stale_revision_cannot_overwrite_a_second_external_change`, `src/services/document-service/recovery.test.ts::AC-O-1 AC-K-3: 競合の版を確認中`, `src/services/document-service/recovery.test.ts::AC-K-4: 通知済みの版へ戻ったら`, `src/services/document-service/recovery.test.ts::AC-O-1: 保存競合の版照会中に自分の変更を残したら`
- 防ぐもの: 外部変更の読込と編集・IME 未同期入力・先行保存後の変換取消・切替・削除が競合したときの、無条件の上書き・自動再読込による消失・誤競合・別文書への流し込み（G-007 と同じ、データ消失の系統）。競合表示後の未通知の外部版を「自分の変更を残す」で上書きすることや、同じ版の重複通知による再読込の中断も防ぐ。読込・退避中に通知済みの版に戻ったときに途中の版を clean として表示することや、照会中に解決した競合の再発も防ぐ
- きっかけ: PR #38（保存保護の統合）、PR #58（IME 変換中・確定直後の未同期入力に対する外部変更の保護と先行保存後取消の clean 復元を追加）、PR #65（独立レビューで判明した外部通知と復元処理の競合）
- 意図: G-007 は画面から見た結果、これはサービス層の競合の分岐を細かく見る。タイミングの競合は E2E では再現しにくいのでここに残す
- 決定論的: はい
- 最終棚卸し: 2026-12-24
- 統合・削除候補: なし

### G-015 行末コードの保持（.gitattributes）
- 種類: 設定
- 状態: 有効
- 場所: `.gitattributes::eol=lf`
- 防ぐもの: Windows の checkout で仕様書・ソースの改行が CRLF に変換され、行末を無断変換しない本製品の挙動のテスト入力やスナップショットが環境で変わること
- きっかけ: 初期実装
- 意図: AGENTS.md §8（Line ending の無断変換の禁止）と同じ考え方をリポジトリ側にも適用している。ユーザーの CRLF 文書の保持そのものは G-006 が見る
- 決定論的: はい
- 最終棚卸し: 2026-12-24
- 統合・削除候補: なし

### G-016 SettingsModal の focus trap と backdrop 閉鎖時の focus 復元テスト
- 種類: テスト
- 状態: 有効
- 場所: `e2e/settings.spec.ts::AC-M-3 AC-I-8:`, `e2e/settings.spec.ts::AC-I-4 AC-I-6 AC-I-7 AC-I-8:`, `src/features/settings/SettingsModal.test.tsx::AC-M-3 AC-I-8:`, `src/features/settings/SettingsModal.test.tsx::AC-I-4 AC-I-6 AC-I-7 AC-I-8:`
- 防ぐもの: Modal 内の末尾コントロールが disabled のときに Tab が外へ抜ける focus trap の破れ、および Backdrop の mousedown で既定の focus 解除が走って閉じ後に操作元ボタンへ focus が戻らなくなる退行
- きっかけ: #51（Settings Modal の自動テスト導入時に 2 件の実装バグを検出して修正）
- 意図: jsdom の単体テスト（disabled 要素の除外・defaultPrevented）と実ブラウザ E2E（実際の focus 遷移）の両面から Modal のアクセシビリティ退行を止める
- 決定論的: はい
- 最終棚卸し: 2026-12-24
- 統合・削除候補: なし

### G-017 workspace.json の破損・空・未知 version 時の既定値フォールバックテスト
- 種類: テスト
- 状態: 有効
- 場所: `src-tauri/src/settings/mod.rs::fn ac_o_4_corrupt_empty_and_unknown_version_workspace_json_fall_back_to_defaults_without_touching_markdown`
- 防ぐもの: 壊れた JSON・空ファイル・version 欠落・未知の version の `.quiet/workspace.json` を読んだときに panic したり未知 version をそのまま受け入れたりすること、および Workspace 内の `.md` ファイルへ影響すること
- きっかけ: #56（永続化テスト追加時に `load_workspace_metadata` が未知 version を既定値へ倒していない実装漏れを検出して修正）
- 意図: `workspace.json` の異常が Markdown 本文や起動を壊さないこと（architecture.md §13 / NFR §10）を Rust 単体テストで固定する
- 決定論的: はい
- 最終棚卸し: 2026-12-24
- 統合・削除候補: なし

### G-018 Archive・Recent・複数選択メニューに「複製」を出さない E2E
- 種類: テスト
- 状態: 有効
- 場所: `e2e/file-operations.spec.ts::AC-N-6: 右クリック「複製」で同じフォルダに新しい行ができ、Archive・Recent・複数選択のメニューには出ない`
- 防ぐもの: Archive 区分の行・Recent 行・複数選択の Context menu に 1 件専用の「複製」が出てしまうこと（Archive 行では複製されたファイルが未アーカイブのまま Notes へ現れる不具合を防ぎ、ADR-024 の 1 件専用操作の制約も守る）
- きっかけ: Issue #49（`FileContextMenu` が `archived` を見ずに「複製」を無条件で出していた）
- 意図: `FileContextMenu` を Notes と Archive で共用しているため、項目を追加・編集するときに `archived` の分岐を落としやすい。E2E で 3 経路（Archive / Recent / 複数選択）まとめて不在を確かめる。メニューを分離するか項目表を単体テストで網羅するなら移行を検討する
- 決定論的: はい
- 最終棚卸し: 2026-12-24
- 統合・削除候補: なし

### G-019 ショートカットの衝突と IME 変換中の横取りのテスト
- 種類: テスト
- 状態: 有効
- 場所: `src/features/shell/shortcuts.test.ts::新しいキーは既存のショートカットと重ならない`, `src/features/shell/shortcuts.test.ts::IME の変換中（%s）の F8 / F9 は一切拾わない`, `src/features/shell/shortcuts.test.ts::IME の変換中（%s）の Enter は一切拾わない`, `src/features/editor/focus-typewriter.test.ts::は CodeMirror のコマンドに当たらない`, `src/app/ime-autosave.test.tsx::AC-Q-9: isComposing / keyCode 229 / CodeMirror compositionStarted の各条件で F8・F9・Enter がモード切替も preventDefault も起こさない`, `e2e/focus-modes.spec.ts::AC-Q-9 AC-Q-8: IME 変換中の F8・F9・Enter でモード切替も preventDefault も起きず`, `e2e-native/ime-autosave.spec.ts::AC-Q-9 AC-C-2 AC-J-3 AC-J-9 AC-J-10: 変換中の F8・F9・Enter でモード切替や余分な改行が起きず`
- 防ぐもの: アプリのショートカットが、CodeMirror のキーマップ・WebView2 / Chromium の既定キー・IME のキーと重なること。変換中（`isComposing` / `keyCode 229` / CodeMirror の `view.composing`・`view.compositionStarted`）の修飾キーなしキー（F8 / F9 / Enter）をアプリや CodeMirror が横取り・`preventDefault()` して、モード切替・余分な改行・IME 変換/確定の破壊を起こすこと
- きっかけ: ADR-034 の導入 PR（修飾キーなしのショートカットを初めて入れた。事故の前に入れる予防のガード）、issue #80（`compositionstart` 直後の `view.compositionStarted` と変換中 `Enter` に対する `App.tsx` / `list-keymap.ts` / `extensions.ts` の抜けを再現テストで検出・固定）
- 意図: キーの衝突は人の目では見落としやすく、IME の横取りは文章を壊す（principles §11(c)）。ショートカットを足すときは、衝突させてはならないキーの一覧へ追記して広げる。**合成入力と実機 Microsoft IME の境界**: 自動テストは `isComposing` / `keyCode 229` / `compositionStarted`・CDP 合成変換下でアプリと CodeMirror がショートカット発火や `preventDefault()`・余分な改行を行わないことまでを保証する。OS の Microsoft IME 側が F8（半角カナ）/ F9（全角英数）を実際に変換キーとして受理し、確定 Enter で欠落・余分な改行が無いことは Windows 実機確認（`test-strategy.md` §5）で補う
- 決定論的: はい
- 最終棚卸し: 2026-12-24
- 統合・削除候補: なし

### G-020 Crash recovery の snapshot を失わないテスト
- 種類: テスト
- 状態: 有効
- 場所: `src/services/document-service/recovery.test.ts::AC-O-1: ファイルの内容に戻しても本文は消さずに退避し`, `src/services/document-service/recovery.test.ts::AC-O-1: 選ばずに別の文書へ移っても`, `src/services/document-service/recovery.test.ts::AC-O-1: snapshot を残せないときは文書を離れない`, `src/services/document-service/recovery.test.ts::AC-O-1: 確認中に Rename したら`, `src/services/document-service/recovery.test.ts::保存に失敗した文書を破棄して閉じても`, `src-tauri/src/settings/mod.rs::fn discarded_recovery_snapshot_is_kept_aside_not_deleted`, `e2e-native/recovery.spec.ts::AC-O-1 AC-O-2: クラッシュ後に開くと`, `src/services/document-service/recovery.test.ts::AC-O-1: Rename 先に書けなければ`, `src/services/document-service/recovery.test.ts::AC-O-1: 退避に失敗したら`, `src/services/document-service/recovery.test.ts::AC-O-1: 退避中の追記`, `src/services/document-service/recovery.test.ts::AC-O-2: 保存前に始まった`, `src/services/document-service/recovery.test.ts::AC-O-1: 保存失敗後の破棄で最新`, `src-tauri/src/settings/mod.rs::fn reads_v019_recovery_without_rewriting_the_note`, `e2e-native/recovery.spec.ts::AC-O-1 AC-O-3 AC-K-3: v0.1.9`, `e2e-native/recovery.spec.ts::AC-O-1 AC-K-3: 古い控えから「自分の変更を残す」で原稿を保存し、退避した元の外部版を変更履歴から復元できる`, `e2e-native/recovery.spec.ts::AC-O-1 AC-K-3: backup_external_revision と保存は版不一致・許可範囲外のパスで拒否し原本を上書きしない`, `src/services/document-service/recovery.test.ts::AC-O-1: 保存競合の版照会中に通知が来ても`, `src/services/document-service/recovery.test.ts::AC-O-1: 保存競合の版照会が退避中に`, `src/services/document-service/recovery.test.ts::AC-J-8 AC-O-1: 破棄して閉じた本文を再オープンで復元しない`, `src/services/document-service/recovery.test.ts::AC-J-8 AC-O-1: 破棄して閉じる退避中に定期書込が発火`, `src/services/document-service/recovery.test.ts::AC-J-8 AC-O-1: 終了しなかったときは版照会完了後も最新の復元候補を残す`, `src/services/document-service/recovery.test.ts::AC-O-2: 旧版の snapshot で再起動後の Ctrl+S`, `src/services/document-service/recovery.test.ts::AC-O-1: 保存前の snapshot 確認中に競合`, `src/services/document-service/recovery.test.ts::AC-O-1: 復元確認中の終了時に snapshot 書込中の IME`, `src/services/document-service/recovery.test.ts::AC-O-1: 退避中の終了要求を捨てずに退避後に閉じ、破棄後の復元候補を再作成しない`, `src/services/document-service/recovery.test.ts::AC-O-1: 退避の直後に%sが見つかって中止したら、定期書込を待たずに snapshot へ残す`, `src/services/document-service/recovery.test.ts::AC-J-8 AC-O-1: 退避中に始まった IME 入力を失わない`, `src/services/document-service/recovery.test.ts::AC-O-1: 元にした版から原本が変わっていなければ`, `src/services/document-service/recovery.test.ts::AC-O-1: 落ちている間に外で原本が変わったら`, `src/services/document-service/recovery.test.ts::AC-O-1: 古い控えの Ctrl+S は古い控えだと分かる競合にし`, `src/services/document-service/recovery.test.ts::AC-O-1: 古い控えで「自分の変更を残す」を選んでも`, `src/services/document-service/recovery.test.ts::AC-O-1 AC-K-3: 退避後に再競合したら再選択した外部版も退避する`, `src/services/document-service/recovery.test.ts::AC-O-1: 外部版の退避中に停止しても原稿と基準版を復元できる`, `src/services/document-service/recovery.test.ts::AC-O-1: 退避後に控えの更新と原本保存の両方が失敗しても原稿を失わない`, `src/services/document-service/recovery.test.ts::AC-O-1: 古い控えの確認中に改名しても新パスの外部版を退避する`, `src-tauri/src/settings/mod.rs::fn external_backup_preserves_live_snapshot_and_checks_revision`, `src/services/document-service/recovery.test.ts::AC-O-1: 古い控えの確認中に、開いたときと同じ版の通知`, `src/services/document-service/recovery.test.ts::AC-O-1: 版情報の無い v0.1.9 の控えでも`, `src-tauri/src/settings/mod.rs::fn recovery_snapshot_keeps_its_base_revision`, `src-tauri/src/settings/mod.rs::fn failed_recovery_clear_is_reported`
- 防ぐもの: クラッシュ後に残った未保存の本文（recovery snapshot）を、正常 save 以外の経路で消すこと。復元を断る・選ばずに離れる・確認中の Rename・競合の再読込・保存失敗時の破棄のどれでも、snapshot は残るか App Data 内へ退避する。退避中の追記が元ファイルに書かれることや、遅れた書き込みで保存後に旧版が復活することも防ぐ。実アプリでは自動保存を有効にして選択前の原本が変わらないことを確認する。v0.1.9 の保存形式からの更新、選択前の通常終了と再クラッシュ、外部変更が続いた後の退避も確かめる。保存競合の版照会中に通知が来ても未解決なら最新本文を即時に残し、退避済みなら復活させない。「破棄して閉じる」の前・途中・後に版照会が完了した場合と途中で定期書込が発火した場合の再オープン、退避失敗・取消・追記で閉じなかった場合の復元候補も確かめる。保存後に削除できない旧版での巻き戻り、保存前の確認中に来た競合での追記消失、退避中の終了要求による復活と IME 入力の消失も防ぐ。退避の直後に追記・IME 入力が見つかって中止したときに live の snapshot が定期書込（4 秒）まで空になること、退避中に来た終了要求が捨てられてもう一度閉じる操作が要ることも防ぐ。snapshot が元にした版（base）から原本が変わっていたら、復元した本文の Ctrl+S・「続ける」のあとの保存・「元に戻す」のあとの保存が原本（保存済みの新版や落ちている間の外部変更）を上書きせず競合になること、base が一致する本物の未保存の本文は従来どおり Ctrl+S で保存できること、Rust の削除失敗を黙って捨てないことも確かめる。古い snapshot で競合したら古いと分かる文言を出し、「自分の変更を残す」は今の版を discarded へ退避してから上書きし（退避できなければ上書きしない）、同じ版の通知では recovered を競合に替えず、base の無い v0.1.9 の snapshot も更新時刻で古ければ上書きしないことも確かめる。退避失敗後の再起動・再競合・退避中の停止・保存失敗・改名でも、原稿の基準版と上書き対象の外部版を保護する（ADR-039）。さらに実アプリ＋実ファイル IO（`e2e-native/recovery.spec.ts`）で、`backup_external_revision` の Tauri コマンド登録・`expected` 受け渡し・`ensure_allowed` スコープ検査を通して、古い控えからの「自分の変更を残す」で原稿が保存され退避した元の外部版を変更履歴から復元できること、および版不一致（`CONFLICT`）・許可範囲外パス（`OUT_OF_SCOPE`、親ディレクトリ経由を含む）で退避も原本上書きも行わないことを固定する（#106）
- きっかけ: #46 / PR #60（復元 UI の実装。それまで snapshot は書くだけで、捨てる操作は snapshot を即座に消していた）、PR #65（独立レビューで判明した外部通知・終了と復元処理の競合、保存後の削除失敗・停止と #58 統合時の IME 入力）、PR #65 マージ後の独立レビュー（退避中止後の snapshot の空白、退避中の終了要求の取りこぼし）、#76（snapshot の更新と削除が両方失敗すると、再起動後の Ctrl+S で保存済みの新版を旧版で上書きした）、PR #96（#89 の独立レビューで判明した退避中の原稿消失と外部版の退避漏れ）、issue #106（PR #96 独立レビューで実アプリ経路の `backup_external_revision` 通し検証が無かった点の固定）
- 意図: データ消失は仕様の最優先（principles §11(c)）。snapshot を消してよいのは正常 save のあとだけ、という不変条件（ADR-035）を経路ごとに固定する。復元した本文は snapshot が元にした版を基準に保存する（原本が先へ進んでいたら競合にする）、という不変条件（ADR-035 追記）も固定する。G-014 と同じ層だが、守る対象が違う（ディスクの Markdown / App Data の snapshot）。消してよい条件は無い
- 決定論的: はい（実アプリの E2E は G-006 と同じく実機・WebView2 に依存する）
- 最終棚卸し: 2026-12-25
- 統合・削除候補: なし

### G-021 TypeScript と React Hooks の静的検査（npm run lint）
- 種類: CI
- 状態: 有効
- 場所: `.github/workflows/ci.yml#frontend`, `.github/workflows/ci.yml::npm run lint`, `npm run lint`, `.oxlintrc.json::typescript/no-floating-promises`, `.oxlintrc.json::typescript/no-misused-promises`, `.oxlintrc.json::typescript/await-thenable`, `.oxlintrc.json::react/rules-of-hooks`, `.oxlintrc.json::react/exhaustive-deps`, `src/services/native-bridge/window.test.ts::リサイズ時の最大化状態の取得に失敗しても次の通知で更新できる`
- 防ぐもの: Promise の待ち忘れ、同期コールバックへ渡した非同期処理の失敗の見落とし、不要な await、Hook の条件付き呼び出しや依存漏れ。リサイズ時の取得失敗後も次の通知で表示を更新できることは単体テストで確かめる
- きっかけ: Lint・CI 強化 PR（AUTO-070）。リサイズ通知での未処理の拒否と、設定のテストでの act の待ち忘れを検出
- 意図: G-004 の型検査では許される誤用を検出する。同等の検査を型チェックに統合できれば削除可
- 決定論的: はい
- 最終棚卸し: 2026-12-24
- 統合・削除候補: なし

### G-022 Rust の静的検査（Clippy）
- 種類: CI
- 状態: 有効
- 場所: `.github/workflows/ci.yml#rust`, `.github/workflows/ci.yml::cargo clippy --locked --all-targets -- -D warnings`
- 防ぐもの: Rust の本体やテストに Clippy やコンパイラが警告するコードが入ること
- きっかけ: Lint・CI 強化 PR（AUTO-070）
- 意図: G-002 が通っても見逃す誤用を Windows で検出する。本体とテストに同等の検査が入れば統合可
- 決定論的: はい（同じツールチェーンと依存関係で再現可能。stable の更新で警告が増えることはある）
- 最終棚卸し: 2026-12-24
- 統合・削除候補: なし

### G-023 長文 Markdown 編集の性能退行・最適化副作用を防ぐ決定論的ガード
- 種類: テスト
- 状態: 有効
- 場所: `src/domain/document/large-doc-fixture.ts`, `src/domain/document/edit-performance.test.ts::div 内やリスト内のフェンスに続くコードフェンス内の # や引用内の定義参照でも全文解析へフォールバックする`, `src/domain/document/edit-performance.test.ts::リスト記号と空白の反復（ReDoS パターン）でも線形時間で分割判定が完了する`, `src/domain/document/edit-performance.test.ts::513 見出しの文書（LRU 容量 512 境界超過）で 1 セクション編集してもキャッシュスラッシングせず再パースは 1 回だけ`, `src/domain/document/edit-performance.test.ts::1万行ベンチ文書で 1 セクション編集時は未編集セクションがキャッシュヒットし再パースは 1 回だけ`, `src/domain/document/edit-performance.test.ts::1万行ベンチ文書で extractHeadings も編集された 1 セクションだけを再パースする`, `src/features/preview/large-doc-performance.test.tsx::短い文書では Preview がデバウンスなしで即時更新される`, `src/features/preview/large-doc-performance.test.tsx::1万行文書での連続入力中は Preview の再パースが 0 回に抑えられ、確定後に 1 セクションだけ更新される`, `src/features/preview/large-doc-performance.test.tsx::IME 変換中の連続更新で Editor.onChange は 0 回に抑えられ、compositionend で 1 回だけ確定同期される`, `src/features/preview/large-doc-performance.test.tsx::compositionend の 0ms 同期より後に最後の compose トランザクションが届いても、次の入力や blur を待たずに同期される`, `src/features/preview/large-doc-performance.test.tsx::通常文字入力時に fullwidth-input が全文の doc.toString() を生成しない`, `src/features/preview/large-doc-performance.test.tsx::Mist Live は IME 変換中に装飾を再構築せず、ブロック再表示もキャッシュで 0 パースにする`, `src/features/preview/large-doc-performance.test.tsx::IME 確定直後に次の compositionstart が来ても確定文字が即座に同期・保存され、通常確定は保存 1 回に保たれる`, `src/features/preview/large-doc-performance.test.tsx::IME 変換中（未確定）および確定直後の同期待ち中に外部変更が来ても自動再読込せず conflict で保護し、切替でも失わない`, `src/features/preview/large-doc-performance.test.tsx::IME 変換途中の flush 保存後に同じ変換で後続入力しても再 dirty 化され、外部変更や遅延 IO 切替で失われない`, `src/features/preview/large-doc-performance.test.tsx::長文で先頭改行から 150ms 以内にタスク B をクリックしてもタスク A を誤反転せず再描画し、チェック直後の Undo でも表示が同期する`, `src/app/ime-autosave.test.tsx::AC-C-2 AC-J-3: 追記 A の直後の IME 変換が 700ms 自動保存をまたいでも A だけ保存し、確定「漢字」は 1 回だけ保存される`, `src/app/ime-autosave.test.tsx::AC-C-2 AC-J-3: 追記 A の直後の IME 変換が 700ms 自動保存をまたいだ後に取り消すと、A のまま clean に戻り余分な保存をしない`, `src/features/toc/TocPopover.test.tsx::長文の再読込（loadId 変化）や文書切替直後に旧目次が残らず即時更新される`, `src/features/shell/use-sync-scroll.test.tsx::追記後の再計測でも追加スクロールなしで Preview が Editor に同期される`, `src/features/shell/use-sync-scroll.test.tsx::エディタにフォーカスを置いたままプレビューをホイールで動かした後に画像が読み込まれても、プレビューをエディタ側へ引き戻さない`, `e2e/external-reload.spec.ts::AC-K-3 AC-K-4: IME 変換中（未確定）に外部変更が届いても黙って再読込せず競合バナーで入力を保つ`, `e2e/external-reload.spec.ts::AC-J-16: IME 変換中（未確定）のまま別ノートへ切り替えて戻っても入力が失われない`, `e2e/external-reload.spec.ts::AC-K-3 AC-K-4 AC-Q-8: フォーカス・タイプライター有効下でも変換途中の blur 保存後の後続入力が外部変更で消えない`, `e2e/external-reload.spec.ts::AC-K-2 AC-Q-8: 先行自動保存の完了後に変換を取り消すと clean に戻り、次の外部変更で誤競合しない`
- 防ぐもの: 数千〜1万行級の長文 Markdown 編集での性能退行（連続入力・IME 変換中の同期フル再パース・DOM 全面差替・Mist Live 装飾の不要な再構築・513 見出し等 LRU 容量境界でのキャッシュスラッシング・正規表現バックトラッキングによる分割判定停止・通常入力での `doc.toString()` 呼び出し）、および最適化の副作用によるデータ消失・誤操作（IME 確定直後の次変換開始・変換が自動保存 700ms をまたぐ場合の未確定文字保存混入/確定二重保存/取消後の dirty 残り・変換途中 blur 保存後の後続入力・未確定変換中の外部変更や遅延 IO ノート切替による文字消失、先行保存後の変換取消による誤競合、古い Preview での別タスク誤反転と Undo 表示不整合、`div`/リスト内フェンスや引用/エスケープ `\]` 参照定義の誤分割、再読込・文書切替直後の旧目次残存、追記・再計測後のスクロール同期漏れ、0ms 同期より遅れて届いた確定トランザクションでの dirty 残り、画像読込の再計測でのフォーカス側への引き戻し）
- きっかけ: PR #58（v0.2.0 長文 Markdown 編集の入力遅延最適化とレビュー指摘の修正）、PR #71（#58 の残り3件。ReDoS テストを実時間しきい値から走査回数の線形性へ）、issue #80（先行追記 A の直後の IME 変換が 700ms 自動保存をまたぐ場合の保存呼び出し全件検査を `src/app/ime-autosave.test.tsx` で固定）
- 意図: 時間計測（ms）や実時間（CodeMirror の 20ms 解析予算）に依存すると CI 環境で揺れるため、テスト内時計を固定したうえで、決定論的なベンチ文書・容量境界文書・ReDoS 入力（文字走査回数の線形性）・境界ケースに対する remark パース回数・キャッシュヒット回数・Mist Live 装飾再構築回数・IME 同期/自動保存境界/競合保護（フォーカス・タイプライター有効下含む）・タスク版照合・目次即時更新・再計測後スクロール同期を単体/結合/E2E テストで固定する。G-001 の `npm run check` および G-005 の `npm run e2e` が毎回実行する。実機の OS IME（TSF/IMM32 からのイベント順序や変換候補 UI）は仮想時計・合成イベントでは再現できないため、G-006 の WebView2 CDP 検証と Windows 実機確認（`test-strategy.md` §5）で補う。消してよい条件は無い
- 決定論的: はい
- 最終棚卸し: 2026-12-24
- 統合・削除候補: なし

### G-024 組織の台帳（組織課題・アイデア・育成）・技術ナレッジの必須欄と PR テンプレートの引き継ぎメモ欄・学び欄（check-drift）
- 種類: スクリプト
- 状態: 有効
- 場所: `scripts/check-drift.mjs::組織課題台帳（.specs/org/issues.md）と PR テンプレート`, `.specs/org/issues.md`, `.github/pull_request_template.md::## 引き継ぎメモ`, `.github/pull_request_template.md::## 学び（ナレッジに足すもの）`, `scripts/check-drift.mjs::アイデア台帳・育成台帳・技術ナレッジ`, `.specs/ideas/ideas.md`, `.specs/org/growth.md`, `docs/knowledge/README.md::## 索引`, `scripts/check-drift.test.mjs::アイデア台帳・育成台帳・技術ナレッジの欠けと PR テンプレートの学び欄の欠けを検出する`, `npm run check:drift`
- 防ぐもの: 組織課題台帳（`.specs/org/issues.md`）の項目から「測る数字」「状態」「最終確認日」などの必須欄が抜け、月次ふりかえりで効果を測れない・放置がわからなくなること（ID の重複、状態の値・日付の形式の崩れも含む）。PR テンプレートから「引き継ぎメモ」欄（済んだこと / 次の一手 / 詰まっていること / 未コミットの変更）が消え、担当が止まったときの状況が GitHub に残らなくなること。アイデア台帳（`.specs/ideas/ideas.md`）の項目から出どころ・判断理由・状態などが抜け、採否と理由が残らないこと。育成台帳（`.specs/org/growth.md`）から初回受け入れ率・次に任せる難しさ・手順書が抜けるか、存在しない手順書を指すこと。技術ナレッジ（`docs/knowledge/`）に最終確認日が無い・索引に載っていないファイルが増え、古い前提が見分けられなくなること。PR テンプレートから「学び」欄が消え、学びを残すか確かめる場が無くなること
- きっかけ: 2026-12-16 に Codex と Gemini の担当が利用制限で止まり、状況が端末にしか無かった事故（ORG-001〜003）。本ガードの導入 PR（#68）。アイデア台帳・育成台帳・技術ナレッジ・学び欄への拡張は、製品と技術の底上げと育成のオーナー方針（AGENTS.md §14 / §15、PR #73）
- 意図: AGENTS.md §11 / §12 / §14 / §15 の運用ルールのうち、機械で確かめられる「欄があること」だけを決定論的に保証する（欄に書いたか・中身が正しいかは PR ごとの運用とレビューで、引き継ぎメモの記入は `npm run status` が表示する）。PR テンプレートや台帳を別の仕組み（issue form・外部の台帳）へ移したら、検査をそちらへ移すか削除する
- 決定論的: はい
- 最終棚卸し: 2026-12-24
- 統合・削除候補: なし（G-003 と同じスクリプトに同居させ、新しいスクリプトは増やしていない。防ぐものが運用の欠けでコードのずれと違うため項目は分けた）

### G-026 複数 Window の書込みスコープ・外部変更監視の分離
- 種類: テスト
- 状態: 有効
- 場所: `src-tauri/src/commands/mod.rs::fn window_scopes_are_independent_and_released_on_destroy`, `src/services/native-bridge/window.test.ts::AC-K-1: 外部変更は自分の Window 宛だけを購読し、グローバルな listen を使わない`, `e2e-native/new-window.spec.ts::AC-K-1 AC-K-2: 別フォルダを別窓で開いても両窓で外部変更を読み直す`, `e2e-native/new-window.spec.ts::AC-J-3 AC-J-15: 別フォルダを別窓で開いても両窓からそれぞれのファイルへ保存できる`
- 防ぐもの: 別フォルダを別窓で開くと、プロセスに 1 つの Workspace root と watcher が上書きされ、元の窓の保存が範囲外として拒否され（自動保存が止まる）、外部変更も届かなくなること。グローバルな `listen` が他の窓宛の通知まで受け取ること。閉じた窓の許可範囲や監視が残ること
- きっかけ: v0.2.0 事前監査 4（Windows 実アプリで再現）
- 意図: Rust の単体テストで窓ごとの許可範囲の独立・共有する自己保存記録・破棄時の解放を、Vitest で購読先が自分の窓であることを固定し、G-006 で 2 窓・別フォルダの保存と外部変更の読み直しを実ファイルで確かめる。G-002・G-001 が毎回実行する。複数窓を廃止するまで残す
- 決定論的: はい（Rust・Vitest は外部要因なし。実アプリ E2E は watcher の通知を poll で待つ）
- 最終棚卸し: 2026-12-24
- 統合・削除候補: なし

### G-030 一時ファイルの同期中の外部変更と保存失敗
- 種類: テスト
- 状態: 有効
- 場所: `src-tauri/src/commands/document.rs::fn external_change_during_history_write_is_not_overwritten`, `src-tauri/src/commands/document.rs::fn external_deletion_during_history_write_is_not_recreated`, `src-tauri/src/commands/document.rs::fn ac_k_3_temp_creation_error_does_not_hide_conflict`, `src-tauri/src/filesystem/atomic.rs::fn ac_k_3_preserves_external_edit_during_sync`, `src-tauri/src/filesystem/atomic.rs::fn ac_k_5_preserves_external_deletion_during_sync`, `src-tauri/src/filesystem/atomic.rs::fn ac_j_5_sync_failure_preserves_original_and_cleans_temp`, `src-tauri/src/filesystem/atomic.rs::fn ac_j_5_temp_collision_preserves_both_files`, `src-tauri/src/filesystem/atomic.rs::fn ac_j_5_failed_rename_preserves_target_and_cleans_temp`, `src-tauri/src/filesystem/atomic.rs::fn ac_j_5_checked_rename_failure_preserves_original_and_cleans_temp`
- 防ぐもの: 履歴記録中・一時ファイル同期中の外部編集の上書き、削除済みファイルの再作成、一時ファイルの作成・同期失敗による競合や削除の見落とし、原本破損・一時ファイルの残留・他の保存の一時ファイルの破壊
- きっかけ: 保存・監視の監査 2（#77、AUTO-080）、PR #75 の独立レビューで長いファイル名の保存時に競合が隠れた
- 意図: G-014 のサービス層から操作できない同期直後の実ファイルを検査する。置換方式を変更しても同等の検証を残す。最後の読取りから rename までの競合は対象外（保証の範囲は `domain/file-lifecycle.md` §5）
- 決定論的: はい（同期処理に変更・削除・失敗を差し込む。長い名前の検査に加え、一時名の衝突で作成失敗も、削除・置換を許さない共有モードで原本を開いて置換の失敗も固定する）
- 最終棚卸し: 2026-12-24
- 統合・削除候補: なし

### G-031 自己保存と同じ内容に戻る外部変更の通知
- 種類: テスト
- 状態: 有効
- 場所: `src-tauri/src/watcher/mod.rs::fn ac_j_15_ac_k_1_reports_return_to_saved_content_after_external_edit`, `src-tauri/src/commands/document.rs::fn ac_j_15_ac_k_1_reports_return_to_saved_content_after_reading_external_edit`, `src-tauri/src/watcher/mod.rs::fn ac_k_1_rereads_when_saved_content_returns_before_suppression_is_lifted`, `src-tauri/src/watcher/mod.rs::fn read_observed_reads_once_unless_suppressed_content_differs`, `src-tauri/src/commands/document.rs::fn ac_k_1_rename_target_does_not_inherit_old_self_write`, `e2e-native/file-io.spec.ts::AC-J-15 AC-K-2: 監視が止まっているあいだに B になった文書を開き直したあと、保存時の A に戻しても読み直す`
- 防ぐもの: 自己保存 A の重複通知を外部変更と誤認すること、外部 B の観測後に外部 A を自己保存と誤認すること、履歴判定用の最終保存ハッシュを失うこと。監視が止まっているあいだの外部 B を読み込みで知ったあと、外部 A を自己保存と誤認すること。B を読んでから抑制を解除するまでに届いた A の通知を落として B を表示すること（別の窓の watcher が先に解除した場合を含む）。Rename 先に以前の自己保存の記録が残り、外部変更を落とすこと
- きっかけ: 保存・監視の監査 3（#78、AUTO-081）、#91 の履歴記録との統合（#75）、#78 の再確認で見つけた watcher を通らない経路（PR #125）
- 意図: G-006 の `e2e-native/file-io.spec.ts`（AC-J-15 / AC-K-2）は B の表示後に A に戻し、追記後の実ファイルまで確かめる。OS が通知をまとめることがあるため、Rust では順序を固定して通知数も検査する。B を知る経路は watcher・`read_document`・`document_revision` の 3 つで、読み込みと版の問い合わせは `SelfWrites::read_observed` を通し、読み始めに抑制していた内容と違うものを読んだら読み直す（抑制は窓をまたいで共有するので、自分で解除したかどうかでは決めない）。watcher の判定は比較・解除・判定を 1 つのロックの中で行う。B をどの経路でも観測できなかったときは区別できない（画面も A のままなので表示はずれない）
- 決定論的: はい（Rust は実ファイルに対し通知処理を直接呼ぶ。実アプリ E2E は本文の表示とディスクの中身を poll で待つ）
- 最終棚卸し: 2026-12-24
- 統合・削除候補: なし

### G-032 コマンドパレットの絞り込み直後の Enter
- 種類: テスト
- 状態: 有効
- 場所: `src/features/command-palette/CommandPalette.test.tsx::AC-C-27: 候補を絞った最初の描画から Enter で先頭のコマンドを実行できる`
- 防ぐもの: 絞り込み前の行番号で Enter を処理して、目的のコマンドが実行されないこと
- きっかけ: PR #75 のブラウザ E2E（AC-C-27）が同じ SHA で 2 回失敗
- 意図: G-005 ではキー入力のタイミングが環境で変わる。最初の描画での実行を同等に検査できるまで残す
- 決定論的: はい（React Profiler で候補が 1 件になった最初の描画に Enter を送る）
- 最終棚卸し: 2026-12-24
- 統合・削除候補: なし

### G-060 Quiet が上書きする前の内容を変更履歴に必ず残す
- 種類: テスト
- 状態: 有効
- 場所: `src-tauri/src/commands/document.rs::fn ac_s_2_overwriting_opened_and_external_content_keeps_it_first`, `src-tauri/src/history/mod.rs::fn ac_s_2_before_overwrite_names_open_and_external`, `src-tauri/src/history/mod.rs::fn ac_s_13_failed_relocate_keeps_the_old_history`, `src-tauri/src/history/mod.rs::fn ac_s_6_prune_all_touches_only_history_and_drops_stale_orphans`
- 防ぐもの: 保存 command が、開いたときの内容や外で変更された内容（Quiet の書いていない内容）を版に残さずに上書きすること。版が BOM・改行コードを変えて残ること。Rename の付け替えに失敗して旧い履歴を失うこと。掃除が `history/` の外（原本・`recovery/`）や書きかけの一時ファイルに触れること
- きっかけ: PR #91（v0.3.0 PR2 履歴の記録。ADR-037「Quiet が上書きした内容は、必ず履歴にある」）
- 意図: 「上書きの前」の判定は Frontend の経路ごと（autosave・Ctrl+S・競合の解消・終了時の保存）に呼び分けると漏れるので、保存 command の中に置いた（ADR-037 §1）。その位置から外れたり、自分の書いた内容の判定（`SelfWrites::last_written`）が変わったりしたら、ここで止まる。時刻は注入した時計で固定する。履歴の機能を廃止するまで残す
- 決定論的: はい（時刻は注入。一時ディレクトリだけを使う）
- 最終棚卸し: 2026-12-24
- 統合・削除候補: なし

### G-061 変更履歴の失敗で原本の保存を止めない
- 種類: テスト
- 状態: 有効
- 場所: `src-tauri/src/commands/document.rs::fn ac_s_12_history_failure_does_not_stop_saving`, `src-tauri/src/history/mod.rs::fn ac_s_12_history_failure_is_recorded_not_raised`
- 防ぐもの: App Data の `history/` に書けない（場所がファイルで塞がれている・権限・容量）とき、保存 command がエラーを返して原本へ保存できなくなること。失敗が記録されず、一覧の先頭に出す材料が無くなること
- きっかけ: PR #91（ADR-037 §6「版を書くのに失敗しても、原本の保存は止めない」）
- 意図: 履歴は補助機能で、原本は無事なので ADR-036 の「データが失われそう」に当たらない。補助側の故障で主機能を止めない向きを固定する（G-025 の recovery と同じ向き）。競合の解消で外部の版を残せないときは上書きしない例外（ADR-038 §3）は、`keepExternal` を付けた保存だけに限り G-063 で確かめる（経路が分かれているので矛盾しない）
- 決定論的: はい
- 最終棚卸し: 2026-12-24
- 統合・削除候補: なし（G-025 と向きは同じだが、こちらは黙って続け、G-025 は持続バナーで知らせる。知らせ方が逆でテストも重ならないので、2026-12-24 の棚卸しで統合しないと決めた）

### G-062 ふだんの画面の常設操作要素と設定項目を許可一覧で照合する（静かさのガード）
- 種類: テスト
- 状態: 有効
- 場所: `src/domain/quietness/allowlist.ts`（許可一覧と照合ロジック。テスト・E2E 専用で本番から import しない）, `src/app/quietness-guard.test.tsx::AC-R-1:`, `src/app/quietness-guard.test.tsx::AC-R-2:`, `src/app/quietness-guard.test.tsx::AC-R-1: aria-hidden の中・クリックのハンドラだけ・セレクタの抜け・本文やノート行への紛れ込みも検出して失敗する`, `src/app/quietness-guard.test.tsx::AC-R-1 AC-R-2: 許可一覧の全項目が実在する ADR・U 決定・AUTO 決定・仕様書を根拠に持つ`, `e2e/quietness.spec.ts::AC-R-1:`, `e2e/quietness.spec.ts::AC-R-2:`, `e2e/quietness.spec.ts::AC-R-1 AC-R-2: aria-hidden の中のボタン・クリックのハンドラだけの要素・設定画面の 3 区画の外のボタンを検出して失敗する`, `src/app/quietness-guard.test.tsx::AC-R-4: 「変更履歴…」「差分を見る」を出すソースは`, `e2e/quietness.spec.ts::AC-R-3: 版があるとき・版を残せないとき`, `e2e/quietness.spec.ts::AC-R-3: 履歴の印`, `e2e/quietness.spec.ts::AC-R-4: 変更履歴と差分の入口は`, `e2e-native/file-io.spec.ts::AC-R-3: 版を残す・起動時に古い版を掃除する`
- 防ぐもの: 機能追加のついでに、ふだんの画面（Sidebar の折りたたみ・展開、Front Matter の有無、Live / Source）へ常設のボタン・入力・リンクが増える・並びが変わること。設定画面の項目・操作部品や `AppSettings` / `DEFAULT_SETTINGS` のキーが、ADR や IMPLEMENTATION-DECISIONS に理由を残さずに増えること。許可一覧の根拠 ID が実在しない決定を指すこと、新しく足す項目が ADR・AUTO 以外（ui-spec.md・requirements.md・U-NNN）だけを根拠にすること。数えるのをすり抜ける書き方（`aria-hidden` の祖先の中、role も tabindex も無いクリックのハンドラだけの要素、href の無いリンク、コントロールの見えない label、summary の無い details、video・iframe、ARIA の widget role、`contenteditable` の全値、開いた Shadow DOM、`.cm-content` の中に足したアプリの部品、ノート行のクラスを借りたボタン、設定画面の 3 区画の外、onClick を持つ label、React の捕捉フェーズのハンドラ、ref やエフェクトの `addEventListener`、Live のウィジェットの中に足した部品、`aria-expanded` まで借りたフォルダ行、設定の背景の中で dialog の外、祖先の `visibility: hidden` を子で戻した部品）も数える。操作要素ではない表示（CSS だけの点、押せない文字、淡い塗り、一瞬の Toast）が、版があるとき・版を残せないとき・競合を解いたあとのふだんの画面に足されることと、「変更履歴…」「差分を見る」の入口が Command Palette・Sidebar の行の Context Menu・競合の banner の外へ広がること
- きっかけ: IDEA-005（第1回アイデア会で採用）、PR #88（v0.3.0 の仕様。PR0 として本番の入口 PR5・PR6 より先に入れる）、PR #111 の独立レビュー（すり抜け 19 通りのうち 15 通りが照合を通った）と追補の PR #115、PR #115 の独立レビュー（別の書き方 4 通りが単体・E2E の両方を通った）と追補の PR #118、PR #127（v0.3.0 の仕上げ。許可一覧は操作要素だけを数えるので、履歴の印が足されても通った）
- 意図: 「画面は静かなまま」（AGENTS.md）をレビューの目だけに頼らず、一覧との完全一致で機械的に止める。新しい常設 UI・設定項目を足すときは、先に決定を残して `allowlist.ts` の `rationale` に根拠 ID を添える。差分は「足りない／余分／並びの違い」を名前つきで出す。収集は `scanQuietness` 1 つにまとめ、単体テスト（jsdom）と E2E（`locator.evaluate` で同じ関数を渡す）が同じ規則で数える。すり抜けの書き方は陽性対照として単体テストに並べ、どれも落ちることを確かめる。操作要素でない表示は、履歴の無いときの画面との画素の比較と、通知の要素の監視で見る（比べ方は `docs/knowledge/screen-comparison-e2e.md`）。静かさの原則を捨てるまで残す
- 決定論的: はい（固定の文書と表示状態だけを使い、時刻・乱数・待ち時間に依存しない）
- 最終棚卸し: 2026-12-24
- 統合・削除候補: なし（G-040 系の通知の静的ガードは「どう知らせるか」、こちらは「何を常設するか」）

### G-063 競合の解消で外部の版を残せなければ上書きしない・B 以外に書かない
- 種類: テスト
- 状態: 有効
- 場所: `src-tauri/src/commands/document.rs::fn ac_t_6_keep_mine_records_external_before_overwrite`, `src-tauri/src/commands/document.rs::fn ac_t_6_external_not_kept_does_not_overwrite`, `src-tauri/src/commands/document.rs::fn ac_t_6_external_too_large_does_not_overwrite`, `src-tauri/src/commands/document.rs::fn ac_t_8_keep_mine_writes_only_against_b`, `src/services/document-service/document-service.test.ts::AC-T-6:`, `src/app/App.test.tsx::AC-T-6:`, `src/services/document-service/document-service.test.ts::AC-T-8:`, `src/services/document-service/document-service.test.ts::AC-T-5:`, `src/services/document-service/document-service.test.ts::#116:`, `src/app/conflict-compare.test.tsx::AC-T-8:`, `src/services/document-service/document-service.test.ts::P0:`, `src/app/conflict-compare.test.tsx::P0:`, `src/services/document-service/document-service.test.ts::AC-T-8: 退避の書き込み中に C に替わったら`, `src/app/conflict-compare.test.tsx::AC-T-4: Alt+↓ でフォーカスしたボタンで Enter`, `src/services/document-service/document-service.test.ts::#116: 書き込みのあと保存の応答が返る前に同じ本文が書き戻されたら`, `src/services/document-service/document-service.test.ts::書き込みの前に基準の本文が書き直されても`, `src/services/document-service/document-service.test.ts::確かめられないとき:`, `src/services/document-service/document-service.test.ts::確かめているあいだに閉じても`, `src/app/conflict-compare.test.tsx::書けたあとに確かめられず競合に戻っても`, `src/app/conflict-compare.test.tsx::選び直しのための比べ直しに失敗しても`, `src/services/document-service/document-service.test.ts::部分決定を書けたあと`, `src/services/document-service/document-service.test.ts::部分決定の退避のあと、書く前に原本が消えたら`, `src/services/document-service/document-service.test.ts::開いている途中に対象が`, `src/services/document-service/document-service.test.ts::同じ文書を続けて開いたとき`, `src/services/document-service/document-service.test.ts::保存の応答前に旧原稿の破棄を確定しても`, `src/app/conflict-compare.test.tsx::書けた直後に原本が消えても`, `src/features/shell/use-document-close.test.tsx::確認を出しているあいだに本文が替わったら`, `src/features/shell/use-document-close.test.tsx::通常保存の書込応答前に%sが届いても`, `src/features/shell/use-document-close.test.tsx::部分取り込みの書込応答前に%sが届いても`, `src/services/document-service/document-service.test.ts::未確定書込（%s）中に%sが届いても、flush() は決着まで待ってから返り`, `src/services/document-service/save-flow-model.test.ts::固定シードの`, `src/services/document-service/save-flow-model.test.ts::主な流れの全ネイティブ呼び出しで`, `src/services/document-service/save-flow-model.test.ts::書き込み・照合・読み込みの応答を待つあいだに`, `src/services/document-service/save-flow-model.test.ts::モデルが見逃さない:`, `src/domain/document/save-flow.test.ts::未確定のあいだは、どの版の通知も覚える`, `src/domain/document/save-flow.test.ts::の違う応答では、どの段階も動かない`, `src/services/document-service/document-service.test.ts::古い控えを開いたときの版へ書き戻されても`, `src/services/document-service/document-service.test.ts::部分決定 M を書いているあいだに追記したら`, `src/services/document-service/document-service.test.ts::読み直しが重なり、あとの読み直しが失敗したら`, `src/services/document-service/document-service.test.ts::決着のあとに遅れて届いた B の重複通知では`, `src/app/conflict-compare.test.tsx::P1: 部分決定のあと控えの削除待ちに追記しても`, `src/app/conflict-compare.test.tsx::P1: 書込の応答が返らないあいだも比べる画面は閉じられる`, `src/services/document-service/document-service.test.ts::部分決定の決着では、session が結果になるのと同じ同期区間で Editor に渡し`, `src/services/document-service/document-service.test.ts::Editor に渡せなかったら`, `src/services/document-service/document-service.test.ts::部分決定を書けなかったら、Editor に渡さず`, `src/services/document-service/document-service.test.ts::書込の直前に追記と外部の B → C → B が重なっても`, `src/services/document-service/save-flow-model.test.ts::部分決定を書く直前に`, `src/services/document-service/document-service.test.ts::M の退避をやり直す`, `src/services/document-service/document-service.test.ts::部分決定の退避のあと、書く前に停止しても`, `src/services/document-service/document-service.test.ts::保存の準備を待つあいだの追記が控えにあれば`, `src/services/document-service/document-service.test.ts::保存後の控えの削除が`, `src-tauri/src/settings/mod.rs::fn set_aside_body_never_touches_live_snapshot`, `src/services/document-service/document-service.test.ts::AC-T-11: 比べる画面に出した本文は`, `src/services/document-service/document-service.test.ts::比べる画面を開く途中で控えを書けなくても`, `src/services/document-service/document-service.test.ts::控えを書き直すあいだに届いた新しい外部版の通知を`, `src/services/document-service/document-service.test.ts::IME の変換中の本文を取り込んだら`, `src/app/conflict-compare.test.tsx::AC-T-11: 比べる画面が出るまでに原稿が進んだら`, `src/services/document-service/save-flow-model.test.ts::モデルが見逃さない: 比べる画面を開くあいだの追記を`, `src/services/document-service/document-service.test.ts::AC-T-11: 読み込み中の「削除`, `src/app/conflict-compare.test.tsx::AC-T-11:`, `src/app/conflict-compare.test.tsx::AC-T-10:`, `src/services/document-service/save-flow-model.test.ts::比べる画面の読み込みを待つあいだに`, `src/services/document-service/save-flow-model.test.ts::モデルが見逃さない: 読み込みの前に書いた本文と同じなら`
- 防ぐもの: 「自分の変更を残す」で、ほかに控えの無い外部の版 B を履歴に残さずに上書きすること。残せなかったのに banner に控えなしで上書きする操作が出ること。B のあとに届いた C を、B と照合した結果で上書きすること。残せずに競合へ戻ったとき、原稿の基準版が B に替わり、復旧用の控えから B を控えなしで上書きできるようになること。保存中に届いた B の重複通知を新しい変更と誤り、成功した保存や記録できなかった理由（10 MB 超で再試行を出さないこと）を競合で覆うこと（PR #112 のレビュー。`saveDocument` の応答前に通知を挟んで順序を固定する。C は競合のまま）。履歴の置き場所が無いとき、上限超過を再試行できる失敗として返すこと。比べる画面からの決定（すべて自分・すべて外部・部分的な取り込み）で、開いたときの B のあとに届いた C、通知の届かない C、退避の書き込み中に替わった C を上書き・読込すること。部分的な取り込みで、退避・記録・書き込みのどれかが失敗したのに原本や本文を替えること。B の重複通知を無視する照合が、保存の成功後（控えの削除待ち）に外で B と同じ本文が書き直された本物の変更まで捨てること（#116。照合を本文のハッシュから mtime・大きさを含む版の一致に広げた）。逆に、保存 command の応答前に届いた B と同じ本文の書き直しを新しい変更と誤り、成功した保存を捨てて競合にすること（応答前は本文のハッシュ、応答後は版全体で照合する）。保存 command の書き込みのあと、応答が返る前に同じ本文（B、ふだんの保存なら基準の本文）が書き戻された通知を捨て、画面だけを保存済みにすること（PR #117 再レビュー P1。応答待ちに届いた同じ本文・違う版の通知は捨てずに覚え、応答のあとディスクを書いた版と比べて、違えば外部変更として扱い直す。書き込みの前の書き直しは今までどおり保存を成功させる）。原則として、保存・競合解消の流れで確かめられなかったとき（版を読めない・本文を読めない・照合できない）に、保存済み（clean）にすること、覚えた通知を捨てること、控えを消すこと、例外を外へ出して決定の結果を失うこと（PR #117 再々レビュー P1。確かめられなければ外部変更として扱い直し、それもできなければ競合にして本文と控えを残す。失敗の分岐ごとに `確かめられないとき:` のテストを置く）。確かめている間に閉じて離れること、書けたあとで競合に戻ったのに Editor が決める前の本文のままで、本文・控えと食い違うこと、比べ直しの失敗の例外を外へ出すこと（PR #117 再々々レビュー）。これらの順序の隙は、レビューのたびに 1 つずつ見つかったので、モデル検査で組み合わせを網羅する: (1) 操作と差し込みを固定シードの乱数で 2000 通り、(2) 主な流れの全ネイティブ呼び出しの前後で、外部の通知の全種類（変更・同じ本文・書き戻し・通知なし・削除・名前の変更・作り直し・別のファイル）と閉じる操作 × 8 種類の呼び出しの失敗（何もせず失敗・済んだのに失敗）の 2 つ組、(3) 書き込みや読み込みが済んでから応答が届くまでの通知と利用者の操作（追記・離脱の要求・破棄の確定・再読込・別の文書を開く）の 3 つ組を並べ、区切りごとに「本文を失わない」「確かめていないのに保存済みとしない」「Editor・本文・控えが食い違わない」「決定が例外を外へ出さない」「B 以外に書かない」「古い open が表示を切り替えない」を確かめる（`save-flow-model.test.ts`。(2)(3) は組み合わせが実際に起きたことも表明する。手元で約 50 秒）。書けた直後に原本が消えた通知で、書けた結果がどこにも残らないこと。開いている途中の変更・削除の通知を取りこぼし、古い本文を保存済みとして出すこと。決めずに戻ったとき・退避を中止したときに live の控えが空のまま残ること。保存の応答前に旧原稿の破棄（破棄して閉じる・ディスクから再読込）を確定し、まだ画面に出ていない書けた結果まで失うこと（PR #117 再々々々レビューと追加の指摘）。部分的な取り込みを書いたあと控えの削除待ちに外部変更で読み直したのに、組み立てた古い結果を Editor に流して dirty にし、autosave で外部の版を上書きすること（PR #117 独立レビュー P0。結果は loadId と本文が変わっていないときだけ返す）。退避の書き込み中に C に替わったとき、すべて外部で通知なしの C を見逃して B を入れること、通知ありの C を失敗として閉じ選び直させないこと。競合の解消の書き込み失敗で save_error になり、差分の入口と B を失うこと（同 P1）。かたまりのボタンで Enter（ネイティブの click）したあとフォーカスが外れ、続くキー操作が比べる画面に届かないこと（同 P2）。書込が決着する前に届いた通知を、知っている版（古い控えを開いたときの原本など）だからと捨て、書けた部分決定を保存済みのまま失うこと（87e88b6 の独立レビュー P1。未確定の書込を `src/domain/document/save-flow.ts` の状態機械に持ち、どの版の通知も覚えてディスクに聞く）。書込中の追記で、決めて書けた本文を黙って上書きすること。読み直しが重なり、あとの失敗で出した「古い内容の可能性」の警告を先の完了が消すこと。モデル検査の例外（`silent` と `stored`）が重なって見逃すこと（既知の誤りを入れたサービスを必ず検出する陽性対照を置く）。決着を session に出したあと Editor への反映が控えの片付けまで遅れ、そのあいだの追記が自動保存で部分決定を上書きすること（f198554 の独立レビュー P1。決着と同じ同期区間で Editor に入れ、それまで Editor は読み取り専用。モデルは入力の瞬間に Editor と本文の一致を確かめる）。書けたが画面に出ていない部分決定を、決着の分岐の書き漏れで控えに残さず、次の外部変更で失うこと（42db480 の独立レビュー P1。分岐ごとに退避を返すのをやめ、書けたときに `unseen` へ置き、画面に出すか控えに残したときだけ消す。残せないうちは競合を終えない。モデルの I7 は、原本にあるだけでは残ったと数えない）。1 つしかない live の控えをほかの本文の中継に使い、途中で停止したときに原稿を失うこと（15e27fb の独立レビュー P1。ADR-040。モデルの I8 は、すべてのネイティブの呼び出しの直前・直後で live に原稿があることを確かめる）。比べる画面を開くあいだの追記（IME の変換を含む）が、画面に出たのに控えに届かず、停止すると消えること。比べる画面の読み込みを待つあいだに「削除 → 定期書込 → 取り消し・IME での再入力」と進み、見せた本文が控えに無いまま開くこと。開き始めてから閉じるまで Editor に入力できること、読み込みが返らないときに閉じる・移動するができない・読み取り専用のまま戻らないこと。未確定の書込（`preparing` / `writing` / `verifying`）中に外部変更・削除が届いて `saveState` が `conflict` / `missing` になった状態で `flush()` / `closeDocument()` が呼ばれたとき、`isUnsettled(this.flow)` の決着を待たずに返り、旧 `session`・古い本文で終了確認が先行表示されて「破棄して閉じる」の誤失敗や古い本文のコピー保存が起きること（#140）
- きっかけ: v0.3.0 PR4（ADR-038 §3「残せなかったら上書きしない」、AC-T-6 / AC-T-8）、v0.3.0 PR5（比べる画面からの決定、#116、PR #117 の独立レビューと 5 回の再レビュー）、PR #117 の 182ac13 への独立レビュー P1、#140（未確定書込中の外部変更・削除で `flush()` が `isUnsettled(this.flow)` を待たずに返った）
- 意図: 記録と上書きを同じ保存 command の中に置き、記録の失敗をエラーで返す。ふだんの保存（G-061）は止めない向きなので、`keepExternal` の有無で経路を分けて両方を固定する。履歴の置き場所は「ファイルで塞ぐ」「置き場所なし」、上限は `Limits` の注入で再現する
- 決定論的: はい（時刻は注入。一時ディレクトリと browser fallback だけを使う。#116 は fake timers の時刻を進めて mtime だけを替える。モデル検査は固定シードの乱数と fake timers で、差し込みは呼び出しの回数で決め、待ち時間に依存しない）
- 最終棚卸し: 2026-12-25
- 統合・削除候補: なし。モデル検査は CI で約 69 秒（単体テスト全体の約 70 秒のほぼ全部。2026-12-24 の PR #127 の実測）。別 job の E2E（3〜4 分台）より短く、PR の待ち時間を延ばしていないので残す。延ばすようになったら、(2) の「呼び出しの前」を「1 つ前の呼び出しの後」に寄せて減らす

### G-064 Front Matter と Editor の本文の境目がずれて YAML を失わない
- 種類: テスト
- 状態: 有効
- 場所: `src/app/frontmatter-boundary.test.tsx::通常読込のあと 1 文字ずつ入力して保存しても、YAML が残る`, `src/app/frontmatter-boundary.test.tsx::末尾改行の無い版へ全体復元したあとも`, `src/app/frontmatter-boundary.test.tsx::本文に Front Matter を書いて閉じても`, `src/app/frontmatter-boundary.test.tsx::本文に書いた Front Matter を Raw で替えたあと`, `src/app/frontmatter-boundary.test.tsx::Raw に閉じフェンスを書いて境目が動いても`, `src/app/frontmatter-boundary.test.tsx::Raw で境界を動かして保存したあと本文へ追記し`, `src/app/frontmatter-boundary.test.tsx::履歴の全体復元後に Raw で境界を動かして保存し`, `src/app/frontmatter-boundary.test.tsx::IME の変換中に保存しても`, `src/domain/document/frontmatter.test.ts::切り出した前置き %j に本文をつないでも`, `e2e-native/file-io.spec.ts::AC-G-11: Raw で Front Matter の境界を動かして保存したあと、本文へ追記して Undo・Redo しても行が消えない`, `e2e-native/file-io.spec.ts::AC-G-11 AC-G-12: 末尾改行なしの Front Matter だけの文書へ a→保存→b→保存しても YAML が消えず、Undo で改行なしに戻る`
- 防ぐもの: Editor の外に持つ Front Matter と Editor の本文をつないだ全文が、元の全文と食い違うこと。(1) 閉じフェンス（`---` / `...`）で終わる文書への入力で `---a` になり、次の入力で YAML が消える、(2) 本文に Front Matter を書くと次の入力で二重になる、(3) メタデータの編集で境目が動いたあと、本文の入力が古い内容で上書きする
- きっかけ: issue #128（PR #124 の独立レビュー）。(2)(3) は同じ原因の別経路として修正時に見つけた。実アプリ・実ファイル IO と Undo・Redo の回帰検証を issue #129・#131 で固定した
- 意図: 全文は常に「前置き + Editor の本文」で、Editor から来た全文を切り直さない、という約束を App 単体と実アプリ E2E（実ファイル IO）の両方で固定する。入力の間に再描画を挟まないと再現しないため、純粋関数のテストだけでは足りない。Front Matter も Editor の中に持つ作りに替えたら削除する
- 決定論的: はい
- 最終棚卸し: 2026-12-25
- 統合・削除候補: なし

### G-065 Rename 後に recovery/discarded の退避本文を失わない
- 種類: テスト
- 状態: 有効
- 場所: `src-tauri/src/settings/mod.rs::fn ac_s_13_relocate_discarded_moves_key_and_path_without_touching_others`, `src-tauri/src/settings/mod.rs::fn ac_s_13_relocate_discarded_handles_same_timestamp_collision_and_case_rename`, `src-tauri/src/settings/mod.rs::fn ac_s_13_relocate_discarded_partial_failure_keeps_all_old_files_and_cleans_new`, `src-tauri/src/settings/mod.rs::fn ac_s_13_relocate_discarded_delete_failure_and_interruption_do_not_evict_other_docs_on_prune`, `src-tauri/src/settings/mod.rs::fn ac_s_13_relocate_discarded_round_trip_after_delete_failure_does_not_duplicate`, `src-tauri/src/settings/mod.rs::fn ac_s_13_relocate_discarded_read_or_dir_failure_keeps_all_old_files_and_returns_err`, `src-tauri/src/settings/mod.rs::fn ac_s_13_relocate_discarded_concurrent_target_race_and_post_commit_error_preserve_all_bodies`, `src-tauri/src/settings/mod.rs::fn ac_s_13_prune_discarded_defers_when_new_copy_is_unreadable_and_dedups_after_unlock`, `src-tauri/src/settings/mod.rs::fn ac_s_13_prune_discarded_does_not_delete_reused_filename_when_unreadable`, `src-tauri/src/settings/mod.rs::fn ac_s_13_relocate_discarded_rollback_preserves_file_replaced_by_other_writer`, `src-tauri/src/settings/mod.rs::fn ac_s_13_relocate_discarded_barrier_preserves_bodies_on_new_replace_new_delete_and_old_replace`, `src-tauri/src/settings/mod.rs::fn ac_s_13_relocate_discarded_rollback_preserves_same_id_content_only_change`, `src-tauri/src/settings/mod.rs::fn ac_s_13_discard_recovery_atomic_move_and_live_serialization_preserve_new_snapshot`, `src-tauri/src/settings/mod.rs::fn ac_s_13_cross_document_stash_generation_prevents_stale_remnant_hijack_and_unreadable_promotion`, `src-tauri/src/settings/mod.rs::fn ac_s_13_delete_with_verified_survivor_preserves_last_copy_on_commit_retry_and_prune`, `src-tauri/src/settings/mod.rs::fn ac_s_13_rollback_preserves_new_copy_when_old_source_was_deleted_or_replaced`, `src-tauri/src/settings/mod.rs::fn ac_s_13_same_stash_id_with_different_content_survives_subsequent_prune_and_remains_readable`, `src-tauri/src/settings/mod.rs::fn ac_s_13_lineage_journal_prevents_lock_resurrection_and_post_read_fail_rename_hijack`, `src-tauri/src/filesystem/atomic.rs::fn write_atomic_new_refuses_to_overwrite_existing_file`, `src-tauri/src/commands/history.rs::fn ac_s_13_ac_t_7_rename_keeps_discarded_stashes_readable_via_history`, `src-tauri/src/commands/document.rs::fn ac_s_13_rename_keeps_last_save_and_moves_history`, `src/services/document-service/recovery.test.ts::AC-S-13 AC-T-7: Rename 後も recovery/discarded の退避本文と変更履歴が新パスの一覧から取り出せる`, `src/services/document-service/recovery.test.ts::AC-S-13 AC-T-7: Rename 先に既存の退避本文があっても上書きせず両方残る`, `src/services/document-service/recovery.test.ts::AC-S-13 AC-O-1: Rename で退避本文の付け替えに失敗しても旧退避を消さずに残す`, `src/services/document-service/recovery.test.ts::AC-S-13 AC-T-7: 旧退避の削除に失敗した後に追加退避しても重複を枠に数えず別文書の退避本文を消さない`, `src/services/document-service/recovery.test.ts::AC-S-13 AC-T-7: 旧退避の削除失敗後に逆向き・順向きに再 Rename しても退避本文が重複増殖しない`, `src/services/document-service/recovery.test.ts::AC-S-13 AC-O-1: 退避の読取に失敗したときは部分移行せず旧パス側に全件を残す`, `src/services/document-service/recovery.test.ts::AC-S-13 AC-T-7: 一覧取得と読出しの間に別文書を Rename しても退避履歴 ID が別の本文を返さない`, `src/services/document-service/recovery.test.ts::AC-S-13 AC-T-7: 旧ファイル名の再利用（a→b, c→a）後の退避と掃除でも別退避を誤削除しない`, `src/services/document-service/recovery.test.ts::AC-S-13 AC-T-7: 旧削除失敗後に旧ファイル名が別文書へ再利用され改名連鎖しても、別文書の退避 M が混入・消失せず読取不能時も保護される`, `src/services/document-service/recovery.test.ts::AC-S-13 AC-T-7: 読取失敗中の改名後に旧ファイル名が別文書へ再利用され掃除が走っても、X が w に残り q へ混入しない`, `src/services/document-service/recovery.test.ts::AC-S-13 AC-T-7: 同じ stashId でも本文が異なる 2 件は掃除で重複削除されず両方個別に読み出せる`
- 防ぐもの: Rename 時に `history/` だけを付け替えて `recovery/discarded/` のファイル名の鍵と JSON 内の `snapshot.path` を付け替え忘れることによる退避済み本文の消失、同一タイムスタンプや採番直後の競合による既存退避の上書き、commit・同方向再試行・rollback・`prune_discarded` の全削除経路で生存側（新側・旧側・勝者）が削除または置換されたあとに最後の 1 コピーを削除してしまうこと（生存側を `FILE_SHARE_READ` 等で保持照合したまま削除側を排他照合削除する単一プリミティブ `delete_with_verified_survivor` で防止）、同一 `stashId` で本文または `base` が異なる 2 件を次の掃除・一覧で重複扱いして消すこと（複合論理キー `(stashId, blake3(content), baseFingerprint)` と分岐履歴 ID で防止）、`discard_recovery` の 2 段階移動と live recovery 未直列化による並走 `write_recovery` の新しい控え消失（OS 置換禁止 1 操作移動と `RECOVERY_LOCK` で防止）、読取ロック中の旧世代復活や読取失敗中改名後の旧名再利用・改名連鎖（`a→b, c→a, a→z(ロック中失敗)→w, d→a→q`）による別文書への履歴混入・消失（単調増加 `lineageEpoch`・改名系譜ジャーナル `recovery-lineage.json`・読取不能ファイル名世代メタデータと Rust/`browser-fallback.ts` 両実装での追いつき移行で防止）
- きっかけ: issue #138（Rename 後に `recovery/discarded/` の退避本文が変更履歴一覧から消えて取り出せなくなる。PR #142 独立レビュー〜第 4 回再レビューの P1 11 件および P2 3 件の指摘を反映）
- 意図: `recovery/discarded/` は変更履歴一覧が唯一の取り出し口（ADR-037 §4・AC-S-7・AC-T-7・AC-T-14）。Rust 単体テスト（実ファイル・置換なし原子的確定・OS 置換禁止 1 操作移動と live recovery 直列化・`delete_with_verified_survivor` による生存側保持削除・複合論理キー重複保護・改名系譜ジャーナルによるロック中非復活と読取失敗後改名連鎖の分離・5 万字本文・`list`/`read` 結合）と Vitest（`DocumentService` + `browser-fallback`・改名系譜・複合論理キー分岐 ID・読取不能時保留）の両層で、どの順序・失敗経路でも退避済み本文を失わず別文書へ混入させない不変条件を固定する。退避の保存方式をパス鍵以外へ変えたら見直す
- 決定論的: はい
- 最終棚卸し: 2027-01-01
- 統合・削除候補: なし

### G-040 check-drift の検出漏れを防ぐ回帰テスト
- 種類: テスト
- 状態: 有効
- 場所: `scripts/check-drift.test.mjs`, `scripts/check-drift.test.mjs::テスト名を残した skip・only・空本体を検出する`, `scripts/check-drift.test.mjs::必須ステップの echo 置換をジョブごとに検出する`, `scripts/check-drift.test.mjs::同版指定でも版確定後の検査を省けない`, `scripts/check-drift.test.mjs::package-lock.json の packages[""] だけの版ずれを検出する`, `scripts/check-drift.test.mjs::options・文脈・別名によるスキップと失敗前提を検出する`, `scripts/check-drift.test.mjs::条件つきの登録・途中の return・空の表を検出し、正当な形は通す`, `scripts/check-drift.test.mjs::npm run check から単体テストを外す・絞る変更を検出する`, `scripts/check-drift.test.mjs::テスト設定で対象を絞る・除外する変更を検出する`, `scripts/check-drift.test.mjs::Rust のテストを cfg・cfg_attr・Cargo.toml で外す変更を検出し、例外は意図つきで許す`, `scripts/check-drift.test.mjs::必須ステップの shell 差し替えを検出する`, `scripts/check-drift.test.mjs::通知の統一ルール（ADR-036 §3）の違反と info_only / legacy_info_only の禁止を検出し、正当な形は通す`, `scripts/check-drift.test.mjs::通知の統一ルール（G-003）の action_required ガード・別名呼び出し・スプレッド属性の抜け道を塞ぎ`, `scripts/check-drift.test.mjs::通知の統一ルール（G-003）の data_risk_supplement の流用・空の actions・計算した名前・間接呼び出しを検出する（#107）`, `scripts/check-drift.test.mjs::通知の統一ルール（G-003）の、実行時の名前での取り出し・値としての持ち出し・型や部品の別名を検出する（PR #119 の後続）`, `scripts/check-drift.test.mjs::約 2 秒で消える静かな通知を、時計を止めずに・実時間で待って確かめる E2E を検出する（G-005、#107）`, `scripts/check-drift.test.mjs::インラインエラーの role="alert" は要素単位の許可一覧`, `scripts/check-drift.test.mjs::ブラウザ E2E の壁時計・固定タイマー依存と、メインスレッドからの重い差分関数の直接呼び出しを検出する（G-005）`, `vitest.config.ts::scripts/check-drift.test.mjs`, `scripts/check-drift.mjs`
- 防ぐもの: G-003 が無効・空のテスト（options の `{ skip: true }`・文脈の `skip()`・条件つきの登録や return を含む）、npm script や テスト設定の改変で単体テスト・E2E が外れること、必須コマンドの echo・shell 置換、リリース時の検査漏れ、package-lock.json のルートパッケージの版ずれ、および ADR-036 §3 の通知ルール違反（無印・動的 `urgency` の `showToast`、`info_only` / `legacy_info_only` の再混入、`direct_response_exception` 未許可使用、通常完了経路での `action_required`（actions なし）、`alert`/`confirm`/`prompt`、未許可ファイルでの通知ロール/`aria-live`/`<dialog>` 新設、`notification-exceptions.json` への例外再追加、else 節・任意の否定・`if (error) return` 後・`.then().catch()` の成功経路に置いた `action_required`、`showToast` の別名（配列リテラル・デフォルト値含む）や非 null 表明/括弧経由呼び出し、`setToast` 直呼び、スプレッド属性経由の通知ロール）を見逃すこと
- きっかけ: 監査 7・8（AUTO-090）。PR #66 の独立レビュー（`it(name, { skip: true }, fn)` が検出をすり抜け、`npm run check` から test を外す変更も通った）。通知ルール回帰テストは PR #87（ADR-036 §3.3）、抜け道の回帰テストは PR #92（#87 のレビュー指摘）
- 意図: npm run check で一時ディレクトリの入力だけを変えて検出を確かめ、check:drift ステップ自体の置換も止める。実際のリリースは実行しない
- 決定論的: はい
- 最終棚卸し: 2026-12-24
- 統合・削除候補: なし

### G-025 recovery snapshot の失敗で原本の保存を止めない・データ消失リスク通知を持続バナーで伝えるテスト
- 種類: テスト
- 状態: 有効
- 場所: `src/services/document-service/recovery.test.ts::AC-O-2: 旧版の snapshot を更新できなくても原本への保存は止めず、警告だけ出す`, `src/app/App.test.tsx::復元スナップショット更新失敗（recoveryWarning）は role=alert の持続バナーで表示し`, `src/app/App.test.tsx::外部変更の読み込み失敗（externalChangeError）は role=alert の持続バナーで表示し`, `src/app/App.test.tsx::終了時の保存確認登録失敗（closeGuardError）はノート未選択の空状態でも role=alert の持続バナーで表示し`, `src/features/shell/use-document-close.test.tsx::終了時の保存確認リスナー登録に失敗しても 3 秒 Toast で流さず`, `e2e/recovery.spec.ts::AC-O-2: 復元スナップショットの更新失敗は 3 秒後も消えないバナーで知らせ`, `e2e/external-reload.spec.ts::AC-K-2: 外部変更の読み込み失敗は 3 秒後も消えないバナーで知らせ`, `src/services/document-service/recovery.test.ts::AC-O-2: 旧版の snapshot を更新できず`, `src/app/App.test.tsx::外部変更の読み込み失敗のあと打鍵して dirty になってから「再読み込み」を押しても`, `src/services/document-service/document-service.test.ts::外部変更の読み込み失敗からの再試行は、clean なら読み直し`, `src/app/App.test.tsx::新しいバナー3種（closeGuardError・recoveryWarning・externalChangeError）は Split では編集側`, `src/app/App.test.tsx::外部変更の古い再試行が新しい警告を消さず書き換えない`
- 防ぐもの: 保存前に旧 recovery snapshot を更新する処理が App Data 側で失敗したとき（NOT_FOUND を含む）、本文の保存そのものが save_error / missing になり App Data が直るまで原本へ保存できなくなること。およびデータ消失リスクに関わる 3 経路（復元スナップショット更新失敗・外部変更の読み込み失敗・終了時の保存確認リスナー登録失敗）が 3 秒で消える Toast に戻ってしまい、利用者が気づかないままデータを失うこと（ADR-036 §2.2(B)）。保存を続けた結果、旧版の snapshot が削除の失敗（何も消さない削除・削除前の停止）で残っても、再起動後の Ctrl+S で保存済みの新版を旧版で上書きしないこと（新版は原本に、旧版は再読込で recovery/discarded に残ることを本文で照合する）。外部変更の読み込み失敗バナーの「再読み込み」が、失敗後に打鍵した dirty な本文を競合バナーの明示的な選択なしにディスクの内容で置き換えること。古い再試行の成功・失敗が別文書または同じ文書の新しい読み込み警告を消す・書き換えること。3 種のバナーが Read / Split のどちらかで出なくなること
- きっかけ: PR #65 マージ後の独立レビュー（AUTO-072 の「更新に失敗したら原本を書き換えず再試行を待つ」が、recovery は補助機能という方針に反していた）、PR #87（ADR-036 §2.2(B) による 3 経路の Inline banner 昇格と再現・データ保護テスト追加）、#76（更新の失敗と削除の失敗が重なると、保存を続けたことが再起動後のデータ消失につながった）、PR #92（#87 のレビュー指摘。「再読み込み」が reloadFromDisk を直接呼び dirty な本文を確認なしに置き換えていた）、PR #97（#92 の独立レビューで、再試行中に切り替えた先の警告が消えた）
- 意図: crash recovery は Markdown 本体を壊さない補助機能（file-lifecycle.md §14、principles §11(c)）であり、補助側の故障で主機能（原本への保存）を止めない向きを固定するとともに、データ消失リスク 3 経路が role="alert" の持続バナーで表示され 3 秒後も自動消滅せず手動解消・再試行・再読み込みで回復できることを単体・結合・E2E で固定する。G-020 は snapshot を失わない向き、こちらは snapshot が主機能を止めない向き＋データ消失リスク通知の持続保証。消してよい条件は無い
- 決定論的: はい
- 最終棚卸し: 2026-12-24
- 統合・削除候補: なし（G-020 と同じファイルだが意図が逆。2026-12-24 の棚卸しで統合しないと決めた）

### G-027 実アプリの E2E が利用者の画面のフォーカスを奪わない（check-drift）
- 種類: スクリプト
- 状態: 有効
- 場所: `scripts/check-drift.mjs::実アプリの E2E が利用者の画面のフォーカスを奪わない`, `scripts/check-drift.test.mjs::実アプリの E2E で画面のフォーカスを奪う API と、CDP の接続前の待ち漏れを検出し、例外は意図つきで許す`, `src-tauri/tauri.e2e.conf.json::"focus": false`, `src-tauri/src/window_focus.rs::fn e2e_config_keeps_windows_in_the_background`, `src-tauri/src/window_focus.rs::fn production_config_brings_windows_to_the_front`, `scripts/test-exceptions.json`, `npm run check:drift`
- 防ぐもの: `npm run e2e:native` を手元で回すと、テストが利用者の使っている画面のフォーカスとキー入力を奪うこと。具体的には (1) e2e-native/ のコードが `bringToFront`・OS のキー入力（SendInput / SendKeys / keybd_event・robotjs など）・クリップボードを使う、(2) Frontend が Tauri の窓を `setFocus` する、(3) Rust が `window_focus::bring_to_front` を通さずに `set_focus` / `unminimize` する（tao の `set_focus` は前面化を拒まれると Alt キーを SendInput で送る）、(4) 新しい窓を作る Rust が `focused` を指定せず E2E の `focus: false` を引き継がない、(5) `tauri.e2e.conf.json` の窓が `focus: false` でない、または `--disable-features` が 2 つに割れて `CalculateNativeWinOcclusion` が効かない（作業域の外の窓で描画が止まる）
- きっかけ: オーナー要求「実機の UI テストを、使っている画面のフォーカスを奪わずに動かす」（PR #82、AUTO-110）
- 意図: 前面化を使わずに E2E を書けることは AUTO-110 で確かめた（Playwright は CDP でページの focus を模すので、窓が前面に無くても DOM の focus と入力は届く）。前面化の API を足すと、CI では通ったまま手元でだけ利用者の作業を乱すので、人の注意ではなく check-drift で止める。正当な例外は `scripts/test-exceptions.json` に `rule: "focus-steal"` と理由で書く。e2e-native を廃止するか、別デスクトップ・仮想マシンでしか回さない運用に替えたら削除してよい
- 決定論的: はい（コメントを除いた AST の名前と文字列、Rust はコメント・文字列を除いた字句、設定は JSON で見る）
- 最終棚卸し: 2026-12-24
- 統合・削除候補: なし（G-003 と同じスクリプトに同居させ、新しいスクリプトは増やしていない。防ぐものが利用者の作業の妨げで、テストの無効化と違うため項目は分けた）

### G-028 実アプリの E2E の WebView2 事前ウォームアップ・CDP 接続前待機・失敗時 EBWebView クリーンアップ（check-drift・Vitest）
- 種類: スクリプト
- 状態: 有効
- 場所: `scripts/check-drift.mjs::CDP へつなぐ前にアプリのページを待つ`, `scripts/check-drift.test.mjs::実アプリの E2E で画面のフォーカスを奪う API と、CDP の接続前の待ち漏れを検出し、例外は意図つきで許す`, `scripts/check-drift.test.mjs::実アプリの E2E の globalSetup・connectOverCDP 全ファイル検査・起動失敗時 EBWebView クリーンアップの欠落を検出し、正当な形は通す`, `scripts/native-session.test.mjs::再起動で設定復元を待ち、起動中の中断でも新しいプロセスを終了する`, `scripts/native-session.test.mjs::起動失敗の掃除に失敗しても元の例外を保ち、終了処理を重ねない`, `playwright.native.config.ts::globalSetup`, `e2e-native/global-setup.ts`, `e2e-native/runtime.ts::/json/list`, `e2e-native/runtime.ts::cleanupAfterStartupFailure`, `e2e-native/fixtures.ts::cleanupAfterStartupFailure`
- 防ぐもの: (1) `e2e-native/` 配下のいずれかのコードが CDP の `/json/version` の応答だけを見て `connectOverCDP` し、WebView2 の controller 作成と最初の画面遷移の前につないで Playwright が窓を見失うこと（「Quiet の Window が見つからない」で落ちる）、(2) `playwright.native.config.ts` から `globalSetup`（WebView2 事前ウォームアップ）が消えて新品 CI VM の初回コールドスタートが先頭テストの 30 秒タイムアウトに直撃すること、(3) 起動失敗の `catch` 経路（`fixtures.ts` の `launch()` および `globalSetup`）から `%LOCALAPPDATA%\com.quiet-md.e2e\EBWebView` のクリーンアップが抜けて、初期化途中の `taskkill /F` で壊れたプロファイルを次テストへ引き継ぎ連鎖タイムアウトを起こすこと、(4) 再起動時の設定復元前にサイドバーを操作し、中断時に旧プロセスを終了対象として新しい CDP を残すこと
- きっかけ: #110（run 50076384612 の再起動中断）、E2E（実アプリ）の run 49693843897 の `file-io.spec.ts:23` 失敗（PR #82 で CDP 接続前待機を導入）、および master run 49832310511 の `external-open.spec.ts` Test #1・#2 連鎖タイムアウト（初回 WebView2 コールドスタート 30 秒超過＋初期化途中 `taskkill /F` 後の汚染 `EBWebView` 引き継ぎ。本 PR で `globalSetup` ウォームアップ・通常終了のグレースフル化・起動失敗時 `EBWebView` クリーンアップへ拡張）
- 意図: 待ち時間や `retries` で確率的にやり過ごすのではなく、(1) `globalSetup` で初回コールドスタートを全テストから切り離し、(2) `e2e-native/` 配下のすべての `connectOverCDP` で `/json/list` の `type === "page"` を待ち、(3) 起動失敗時に `LOCALAPPDATA` 側の `EBWebView` を確実にリセットする構造を静的に固定する。再起動途中の後片付けは実際の fixture に偽の子プロセスを渡して検証する。接続方式を tauri-driver 等へ替えたら、この検査を替えるか削除する
- 決定論的: はい（AST で `playwright.native.config.ts` の `globalSetup` 実在、`e2e-native/` 全ファイルの `connectOverCDP` 前の `type === "page"` と `/json/list`、および `launch()` / `globalSetup` の `catch` 経路から `LOCALAPPDATA` + `EBWebView` + `rm` への到達を検査する）
- 最終棚卸し: 2026-12-24
- 統合・削除候補: なし（G-027 と同じ節に同居。防ぐものが WebView2 起動・接続の不安定と連鎖失敗でフォーカス奪取と違うため項目は分けた）

### G-029 実アプリの E2E で、入力の直後に「点が無い」ことだけで保存を待たない（check-drift）
- 種類: スクリプト
- 状態: 有効
- 場所: `scripts/check-drift.mjs::実アプリの E2E で、入力のあとに「点が無い」ことだけで保存を待たない`, `scripts/check-drift.test.mjs::実アプリの E2E で入力の直後に点が無いことだけで保存を待つ形を検出し、点が出たのを見てから待つ形は通す`, `e2e-native/file-io.spec.ts::AC-J-3 AC-J-9 AC-J-10 AC-J-11: 自動保存はディスクへ書き、改行コードと BOM を保ち、他の行を整形しない`, `e2e-native/file-io.spec.ts::AC-J-15 AC-K-2: 自分の保存は外部変更として扱わず、外部で B から保存時の A に戻しても読み直す`, `src-tauri/src/commands/document.rs::SLOW_SAVE`, `npm run check:drift`
- 防ぐもの: `e2e-native/` のテストが、(1) 入力（`keyboard.type` / `keyboard.insertText` / `replaceBody`）の直後に `dirtyDot` の `toBeVisible()` を見ずに `toHaveCount(0)` だけで保存を待つこと（点が出る前の最初の確認で空振りして通り保存を確かめないまま次へ進む、または自動保存の 700ms と保存の IO を 1 つの待ちに押し込む）、(2) `dirtyDot` の `toBeVisible()` のあとにディスクの中身（`expect.poll` による `read` / `readFile`）より先に `dirtyDot` の `toHaveCount(0)` を待つこと（自動保存の 700ms と保存の IO — #91 から最初の保存は上書き前の版・`path.json`・原本の 3 回の `sync_all` — を 1 つの 5 秒待ちに押し込み、CI の一時的な IO の詰まりで落ちる）。あわせて、保存の command が 1 秒以上かかったら区間ごとの時間を `log::warn!` で残し、実アプリの E2E の添付 `quiet.log` から遅れた区間を切り分けられるようにする
- きっかけ: PR #100 の master 追従後の run 50064255930 の `file-io.spec.ts:77` 失敗（点が 5 秒消えなかった）。同じ SHA の再実行・前後 20 回超の run では通り、保存は遅れて完了していた（失敗後のスクリーンショットで点は消え、終了時に破棄の確認も出ていない）。同じ run の他のテストも 1 本 4 秒以上遅れていた。その後 `file-io.spec.ts` の CRLF + BOM 自動保存テスト（`AC-J-3 AC-J-9 AC-J-10 AC-J-11`）に `toBeVisible()` → `toHaveCount(0)` → `expect.poll(read)` の逆順が残っていたため、ディスク確認より先の `toHaveCount(0)` も検出するよう拡張した
- 意図: 待ち時間を伸ばすのではなく、入力が届いた（点が出た）→ 保存の結果（ディスクの中身）→ 点が消えた、の因果の順に待つ形を静的に固定する。正当な例外は `scripts/test-exceptions.json` に `rule: "vacuous-save-wait"`・行番号・理由で書く。保存の状態を点以外（専用の印や User Timing）で待つ仕組みに替えたら、検査をそちらへ移すか削除する
- 決定論的: はい（同じブロックの葉の文および `expect.poll` を AST の順に見る。ブロックを含む文は中のブロックを別に見る）
- 最終棚卸し: 2026-12-24
- 統合・削除候補: なし（G-027 / G-028 と同じスクリプトに同居。防ぐものがテストの待ち方で、窓の扱い・起動の不安定と違うため項目は分けた）

### G-050 自動保存オフでの手動保存・終了取消・再試行
- 種類: テスト
- 状態: 有効
- 場所: `e2e/workspace-and-save.spec.ts::AC-J-4 AC-B-11:`, `e2e/workspace-and-save.spec.ts::AC-J-7:`, `e2e-native/file-io.spec.ts::AC-J-4: 自動保存オフでも`, `e2e-native/file-io.spec.ts::AC-J-6 AC-J-7 AC-J-8:`, `e2e-native/fixtures.ts::toBe("code=0 signal=null")`
- 防ぐもの: 自動保存が Ctrl+S の不発を隠すこと、終了時に置換が拒否されても閉じること、取消後の本文消失、再試行の失敗
- きっかけ: v0.2.0 事前監査 5（#74、AUTO-100）
- 意図: G-005 で時計を止めて保存先を照合し、G-006 で実ファイルへの書き込みとロック解除後の保存、正常終了と再起動後の本文を確かめる。終了時の保護を維持する限り残す
- 決定論的: はい（Windows のファイル共有モードとロック取得の通知を使用。再起動時は設定復元後に起動先が現在位置に出るまで待ってからサイドバーを操作する）
- 最終棚卸し: 2026-12-24
- 統合・削除候補: なし

### G-051 WebView2 の合成 IME 変換中・確定後・取消後の実ファイル
- 種類: テスト
- 状態: 有効
- 場所: `e2e-native/file-io.spec.ts::AC-C-2 AC-J-3: 合成 IME`
- 防ぐもの: 先行入力の自動保存で変換途中の文字が残ること、確定文字の欠落・重複、取消後の誤保存
- きっかけ: v0.2.0 事前監査 6（#74、AUTO-100）
- 意図: G-023 の変換中の状態検査を実ファイルまで広げる。G-006 で実行し、Microsoft IME の実機確認は別途残す。変換中に先行入力を保存する限り残す
- 決定論的: はい（CDP の合成入力と仮想時計。WebView2 に依存。先行保存の応答による再予約も、上限付きで時計を進めて待つ）
- 最終棚卸し: 2026-12-24
- 統合・削除候補: なし

---

## ガードではないもの

`scripts/` の直下と `.github/workflows/` の job のうち、再発防止の検証ではないもの。check-drift が「台帳に載っていない」と
誤検出しないよう、ここへ理由つきで置く（形式: `` `場所` — 理由 ``。`#` つきは job）。

- `scripts/bump-version.mjs` — バージョンを上げるリリース用の道具。bump 後に G-003 の check-drift を呼ぶが、検証の本体は G-003 に登録している
- `scripts/status.mjs` — 開いている PR・検査結果・引き継ぎメモの記入・PR の無いリモートブランチを表示するだけの道具（`npm run status`、AGENTS.md §11）。gh と外部サービスに依存し決定論的でないので CI では実行しない。欄の存在の検査は G-024
- `scripts/agent-bench` — AI エージェントのトークン消費を測る再測定キット（docs/reports）。品質のガードではない
- `.github/workflows/release.yml#release` — リリースの実行そのもの。中の検証は G-011〜G-013 として登録している

---

## 棚卸しで見つけた点（未対応・報告のみ）

- 購読リーク（G-009）: 既知の 3 箇所（App・WindowControls・use-document-close）は実装対応済み。今後増える同じパターンの useEffect は機械的に確かめておらず、WindowControls と use-document-close にはリークのテストも無い（lint ルールか単体テストでの横展開候補）
- テスト名の先頭に AC-ID を付ける規約そのもの（ID の無いテスト名）は、機械では強制していない（`test-strategy.md` §11）。書かれた ID が実在する項目を指すことと、`[x]` の根拠の E2E にその ID が入っていることは G-003 が見る

## 棚卸しの検討事項（今回は入れない）

- 逆方向の検出（台帳にないテスト・ガードを見つける）: 今の check-drift は「台帳 → 実体」と、`scripts/`・workflow の job の載せ漏れだけを見る。テストファイルが台帳に無いことは検出しない
- AC ID の強制: テスト名への AC-ID 付与は強制していない。`acceptance-criteria.md` との対応（根拠・ID の実在）は G-003 が見る
