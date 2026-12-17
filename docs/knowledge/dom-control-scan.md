# 画面の操作要素を DOM から漏れなく数える（静かさのガード G-062）

- 最終確認日: 2026-12-18

## 要点

- セレクタ（`button, a[href], [role=…]`）だけでは足りない。role も tabindex も無いのにクリックできる要素（React の `onClick` だけの `<span>`）、コントロールの見えない `<label>`、summary の無い `<details>`、開いた Shadow DOM の中を、別に拾う。
- React の `onClick` は属性にならないが、要素のプロパティ `__reactProps$…` に入る。jsdom でも本番ビルドでも同じなので、DOM から決定論的に見分けられる。
- 除外は「本当に見えない・押せない」ものだけ（`inert`・CSS の不可視。jsdom は CSS を読まないので `hidden` 属性）。`aria-hidden="true"` は表示もクリックも妨げないので、中の操作要素は数えて違反にする。
- 規則は 1 つの関数（`scanQuietness`）に閉じ、E2E は `locator.evaluate(scanQuietness, args)` で同じ関数をブラウザへ渡す。外側の識別子を参照するとブラウザ側で `ReferenceError` になるので、定数も引数で渡す。

## ハマりどころ

- React は描画先のルート要素（`createRoot` に渡した要素。`__reactContainer$…` を持つ）と、`onClick` を持つ要素に空の `onclick` を付ける（iOS Safari でクリックを拾うため）。`typeof el.onclick === "function"` だけで判定すると、アプリ全体を包む `#root` が「クリックできる要素」として数えられ、ラベルが画面の全文になる。ルート要素は除く。
- jsdom の単体テストでは描画先（`host`）が走査の起点なので、上の問題が出ない。実ブラウザの E2E でだけ落ちる。
- クラス名でまとめる規則（ノート行を 1 項目にまとめる等）は、そのクラスを借りた部品を素通しする。まとめる条件は中身（Markdown のファイル名、`aria-expanded`）でも縛る。

## 根拠

- PR #111 の独立レビュー（https://github.com/yuya-kobayashi1023/quiet.md/pull/111#issuecomment-7810441985）、追補の PR #115
- `src/domain/quietness/allowlist.ts::scanQuietness`、`src/app/quietness-guard.test.tsx::AC-R-1: aria-hidden の中`
