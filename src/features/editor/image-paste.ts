/**
 * クリップボードの画像を貼り付けたら、保存して `![](...)` を挿入する（AUTO-050）。
 *
 * 保存はアプリ側（native bridge を持つ App）の仕事なので、ここは `ImageSaver` を
 * 受け取って呼ぶだけ。テキストの貼り付けには介入せず、既定の貼り付けへ譲る。
 */

import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

/** 画像を保存し、ノートから見た相対パスを返す。保存できなければ null。 */
export type ImageSaver = (file: File) => Promise<string | null>;

export const isImage = (file: File) => file.type.startsWith("image/");

/** クリップボードの中の最初の画像ファイル。無ければ null。 */
export function imageFileIn(data: DataTransfer | null): File | null {
  if (!data) return null;
  const direct = Array.from(data.files).find(isImage);
  if (direct) return direct;
  for (const item of Array.from(data.items)) {
    if (item.kind === "file" && item.type.startsWith("image/")) return item.getAsFile();
  }
  return null;
}

/**
 * `save` は呼ぶたびに最新の saver を返す。App の callback は ref 経由で差し替わるため、
 * 拡張を作った時点の関数を握らない。
 */
export function imagePaste(save: () => ImageSaver | undefined): Extension {
  return EditorView.domEventHandlers({
    paste(event, view) {
      const file = imageFileIn(event.clipboardData);
      if (!file || view.composing) return false;
      const saver = save();
      if (!saver) return false;
      event.preventDefault();
      // 保存して挿入するところは、貼り付けたときに読む（起動時のコードに置かない。G-010）。
      import("./image-paste-insert")
        .then((m) => m.handleImagePaste(view, file, saver))
        .catch(() => {});
      return true;
    },
  });
}
