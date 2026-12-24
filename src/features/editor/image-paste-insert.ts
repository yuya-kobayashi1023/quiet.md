/** 貼り付けた画像を保存して `![](...)` を挿入する（AUTO-050）。貼り付けたときに読む遅延チャンク（G-010）。 */
import type { EditorView } from "@codemirror/view";
import { isImage, type ImageSaver } from "./image-paste";

/**
 * テストから直接叩くための入口。
 *
 * `paste` の DOM イベントは jsdom で組みにくいので、ファイルを受け取った後の
 * 「保存して挿入する」部分をここへ切り出してある。挿入したら true。
 */
export async function handleImagePaste(
  view: EditorView,
  file: File,
  saver: ImageSaver,
): Promise<boolean> {
  if (!isImage(file)) return false;
  // IME の変換中は横取りしない。確定前の文字列を壊す。
  if (view.composing) return false;

  const path = await saver(file);
  if (path === null) return false;

  const { from, to } = view.state.selection.main;
  const insert = `![](${path})`;
  view.dispatch({
    changes: { from, to, insert },
    selection: { anchor: from + insert.length },
    scrollIntoView: true,
    userEvent: "input.paste",
  });
  return true;
}
