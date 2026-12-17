# 画面の操作要素を DOM から漏れなく数える（静かさのガード G-062）

- 最終確認日: 2026-12-18

## 要点

- セレクタ（`button, a[href], [role=…]`）だけでは足りない。role も tabindex も無いのにクリックできる要素（React の `onClick` だけの `<span>`）、コントロールの見えない `<label>`、summary の無い `<details>`、開いた Shadow DOM の中を、別に拾う。
- React の `onClick` は属性にならないが、要素のプロパティ `__reactProps$…` に入る。jsdom でも本番ビルドでも同じなので、DOM から決定論的に見分けられる。捕捉フェーズ（`onClickCapture` など）も同じ場所に入るので、名前の一覧に `*Capture` を並べる。
- ref やエフェクトで付けた `addEventListener("click", …)` は、props にも `onclick` にも出ない。テストの側でアプリより先に `EventTarget.prototype.addEventListener` を包み（`installClickListenerProbe`）、要素に記録を残して数える。単体テストはファイルの先頭、E2E は `page.addInitScript`。入れ忘れると数え漏れるので、`scanQuietness` は記録の仕組みが無ければ例外にする。
- クリック系のハンドラは `<label>` にも付けられる。label を「対応するコントロールが見えているか」だけで判定して return すると、ハンドラの判定まで届かない。
- 除外は「本当に見えない・押せない」ものだけ（`inert`・CSS の不可視。jsdom は CSS を読まないので `hidden` 属性）。`aria-hidden="true"` は表示もクリックも妨げないので、中の操作要素は数えて違反にする。
- 規則は 1 つの関数（`scanQuietness`）に閉じ、E2E は `locator.evaluate(scanQuietness, args)` で同じ関数をブラウザへ渡す。外側の識別子を参照するとブラウザ側で `ReferenceError` になるので、定数も引数で渡す。

## ハマりどころ

- React は描画先のルート要素（`createRoot` に渡した要素。`__reactContainer$…` を持つ）と、`onClick` を持つ要素に空の `onclick` を付ける（iOS Safari でクリックを拾うため）。`typeof el.onclick === "function"` だけで判定すると、アプリ全体を包む `#root` が「クリックできる要素」として数えられ、ラベルが画面の全文になる。ルート要素は除く。
- jsdom の単体テストでは描画先（`host`）が走査の起点なので、上の問題が出ない。実ブラウザの E2E でだけ落ちる。
- クラス名でまとめる規則（ノート行を 1 項目にまとめる等）は、そのクラスを借りた部品を素通しする。まとめる条件は中身でも縛る。ファイル行は Markdown のファイル名、フォルダ行は workspace の実フォルダの名前（`noteFolderNames`）。`aria-expanded` のような属性は借りられるので縛りにならない。
- 「この目印の中は除く」も同じで、`.live-widget` の中を丸ごと除くと、アプリがウィジェットの中に足したボタンが素通りする。除くのはウィジェットの根と、`renderMarkdown` が出しうる部品（リンク・タスク・details / summary）でハンドラの無いものだけにする。
- 設定のように背景（`.settings-backdrop`）の上に dialog を出す画面は、dialog から集めると背景の中の部品を見落とす。背景から集めて、dialog の外は別に数える。
- 実ブラウザの `visibility` は継承され、子で `visible` に戻せる。祖先の `visibility: hidden` で除外せず、要素自身の計算済みスタイルだけを見る（`display: none` と `opacity: 0` は祖先で見てよい）。jsdom の `hidden` 属性も、style 属性の `display` で打ち消せる。
- CodeMirror は `.cm-content` の直下に足した DOM を戻す。E2E で本文に部品を足す陽性対照は、既存のウィジェット（サンプル文書の表）の中に足す。

## 落ちたときの直し方

- 足した部品そのものに `aria-label` を付ける。ラベルが文書の中身で変わらなくなり、決定（ADR か IMPLEMENTATION-DECISIONS）を残して許可一覧に載せられる。
- 容器（`main.workspace` など）にクリック系のハンドラ（例: エディタへフォーカスを戻す `onMouseDown`）を付けて、`workspace:clickable:<本文の全文>` のように落ちたときは、まずハンドラを押す部品の側へ移せないか考える。どうしても容器に要るなら、容器に `aria-label` を付け、決定を残して一覧に載せる。

## 根拠

- PR #111 の独立レビュー（https://github.com/yuya-kobayashi1023/quiet.md/pull/111#issuecomment-7810441985）、追補の PR #115
- PR #115 の独立レビュー（https://github.com/yuya-kobayashi1023/quiet.md/pull/115#issuecomment-7811483553）、追補の PR #118
- `src/domain/quietness/allowlist.ts::scanQuietness`、`src/app/quietness-guard.test.tsx::AC-R-1: aria-hidden の中`
