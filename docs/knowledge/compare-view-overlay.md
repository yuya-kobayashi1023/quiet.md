# 比べる画面を Editor の上に重ね、閉じたら元の画面に戻す

- 最終確認日: 2026-12-18

## 要点

- 比べる画面（`src/features/compare/CompareView.tsx`）は、`.workspace` のグリッドの同じ升目に重ねる不透明な層。下の Editor / Preview の pane は**外さず、隠さず、`inert` にするだけ**（AUTO-132）。
  閉じるとモード・Sidebar・スクロール位置・カーソル位置がそのまま残っている（AC-R-5）。
- 重ねるには、下の pane も升目を明示する（`grid-row: 1` と `grid-column`）。自動配置の要素は、明示した要素と重ならない升目を探して列を増やしてしまう。
- 画面ごと `lazy()` で読み込み、App（Entry）に置くのは `lazy()` 1 か所と状態 1 つ。それでも Entry は 109.66 → 109.99 kB（上限 110.00 kB）。入口を作る PR5 / PR6 は、Entry に足すものを最小にするか、予算の見直しを先に決める。（その後 #95 で Entry を 98.6 kB / 上限 110 kB に下げた。入口の足し方は `lazy-loading-entry-budget.md`）
- 差分の計算は module Worker（`new Worker(new URL("./compare-worker.ts", import.meta.url), { type: "module" })`）。Tauri の CSP（`default-src 'self'`）のままで動く。jsdom などの Worker が無い環境では、1 フレーム描いてから UI thread で計算する。

## ハマりどころ

- pane を `visibility: hidden` で隠すと、閉じたあとに Editor のスクロールが 250px ほど戻った。CodeMirror の IntersectionObserver が「見えるようになった」で測り直し（`EditorView.measure < DOMObserver.onScrollChanged`）、Split では同期スクロール（`use-sync-scroll.ts`）がそれを Preview にも伝える。覆うだけにすれば測り直しが起きない。
- 開発サーバーでは React の StrictMode が effect を「付ける → 外す → 付け直す」。外すときに Editor へフォーカスを返すと、CodeMirror が比べる画面の下でカーソルの位置までスクロールする。フォーカスは次のフレームで返し、そのとき開き直されていたら返さない。
- `.workspace[data-comparing] > *` のような広いセレクタは `.compare` より詳細度が高い。比べる画面自身の升目は `.workspace[data-comparing] > .compare` で指定し直す。
- E2E で「閉じたら同じスクロール位置」を確かめるときは、利用者が操作するペインだけをスクロールする。両方のペインを直接動かすと、同期スクロールの写像と食い違った状態から始まり、閉じたあとに同期スクロールが「正しい」位置へ直して不一致になる。
- 比べる画面の要約に `aria-live` を付けると check-drift（G-003、ADR-036 §3.2）が止める。結果（「競合を解決しました」）は App の既存の `.sr-only` の `role="status"`（`notifyQuiet` の文言だけの呼び出し）で伝える。競合の入口と決定は `conflict-decide-against-b.md`。

## 根拠

- ADR-038 §2、ADR-037 §4、AC-R-5、AC-R-8、AUTO-132、PR #93
- `e2e/compare-view.spec.ts::AC-R-5:`、`src/features/compare/CompareView.test.tsx`、`src/features/compare/compare.css`
