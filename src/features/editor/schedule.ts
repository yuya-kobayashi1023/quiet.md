/**
 * 「あとで 1 回だけ走らせる」予約。戻り値で取り消せる。
 *
 * IME の確定（compositionend）の直後は、CodeMirror がまだ確定した文字を読み終えていない。
 * 次の描画フレームまで待ってから触る。テストでは手で進める scheduler に差し替える。
 */
export type Schedule = (run: () => void) => () => void;

export const nextFrame: Schedule = (run) => {
  if (typeof requestAnimationFrame !== "function") {
    const id = setTimeout(run, 16);
    return () => clearTimeout(id);
  }
  const id = requestAnimationFrame(run);
  return () => cancelAnimationFrame(id);
};
