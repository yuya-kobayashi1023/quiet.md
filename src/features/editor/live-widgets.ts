import { EditorView, WidgetType } from "@codemirror/view";
import { tableCellOffset } from "@/domain/document/live-markdown";
import { renderMarkdown } from "@/domain/document/markdown";
import { assetUrl } from "@/services/native-bridge";
import type { OpenTable } from "./table-edit";

/** DOM が再利用されても、オフセットはその時点の文書から取得する。 */
export class LiveTask extends WidgetType {
  constructor(readonly checked: boolean) {
    super();
  }

  override eq(other: LiveTask) {
    return other.checked === this.checked;
  }

  toDOM(view: EditorView) {
    const input = document.createElement("input");
    input.type = "checkbox";
    input.checked = this.checked;
    input.className = "live-task";
    input.setAttribute("aria-label", "タスクの完了を切り替える");
    input.onmousedown = (event) => event.preventDefault();
    input.onclick = () => {
      const from = view.posAtDOM(input);
      const marker = view.state.sliceDoc(from, from + 3);
      if (!/^\[[ xX]\]$/.test(marker) || view.state.readOnly) {
        input.checked = this.checked;
        return;
      }
      view.dispatch({
        changes: { from: from + 1, to: from + 2, insert: this.checked ? " " : "x" },
        userEvent: "input.toggle",
      });
    };
    return input;
  }
}

/** Preview と同じサニタイズ・画像解決を、画面内のウィジェットだけに適用する。 */
export class LiveBlock extends WidgetType {
  constructor(
    readonly source: string,
    readonly baseDir: string,
    readonly image = false,
    readonly openTable?: OpenTable,
  ) {
    super();
  }

  override eq(other: LiveBlock) {
    return (
      this.source === other.source &&
      this.baseDir === other.baseDir &&
      this.image === other.image &&
      this.openTable === other.openTable
    );
  }

  override ignoreEvent(event: Event) {
    return !(this.openTable && event.type === "contextmenu");
  }

  toDOM(view: EditorView) {
    const dom = document.createElement("span");
    dom.className = "preview-body live-widget";
    if (this.openTable) dom.title = "クリックでテーブルを編集 · Alt + クリックで原文を編集";
    dom.innerHTML = renderMarkdown(this.source, { baseDir: this.baseDir, resolveAsset: assetUrl }).html;
    dom.querySelectorAll("[id]").forEach((el) => el.removeAttribute("id"));
    if (this.image) {
      const img = dom.querySelector("img");
      if (img) {
        img.draggable = false;
        const measure = () => {
          if (dom.isConnected) view.requestMeasure();
        };
        img.addEventListener("load", measure);
        img.addEventListener("error", measure);
        dom.replaceChildren(img);
      }
    }
    // 埋め込みのリンクは WebView 内で遷移させない。クリックはソースの編集を優先。
    dom.querySelectorAll("a").forEach((el) => el.removeAttribute("href"));
    dom.onclick = (event) => {
      event.preventDefault();
      if (!(event.target instanceof Element)) return;
      const cell = event.target.closest("td, th");
      const row = cell?.closest("tr");
      let offset = 0;
      if (cell instanceof HTMLTableCellElement && row) {
        if (this.openTable && !event.altKey) {
          const from = view.posAtDOM(dom);
          this.openTable({
            view,
            doc: view.state.doc,
            pos: from,
            range: { from, to: from + this.source.length },
            cell: { row: row.rowIndex, column: cell.cellIndex },
          });
          return;
        }
        offset = tableCellOffset(this.source, row.rowIndex, cell.cellIndex);
      } else if (this.image) {
        offset = Math.max(0, this.source.indexOf("](") + 2);
      } else if (dom.querySelector("pre")) {
        const lines = this.source.split("\n");
        const pre = dom.querySelector("pre")!;
        const y = event.clientY - pre.getBoundingClientRect().top;
        const css = getComputedStyle(pre);
        const index = Math.max(
          0,
          Math.floor((y - parseFloat(css.paddingTop)) / parseFloat(css.lineHeight)),
        );
        const first = /^ {0,3}(`{3,}|~{3,})/.test(this.source) ? 1 : 0;
        offset = lines.slice(0, first + index).reduce((n, line) => n + line.length + 1, 0);
      }
      const anchor = view.posAtDOM(dom) + Math.min(offset, this.source.length);
      view.dispatch({ selection: { anchor }, scrollIntoView: true });
      view.focus();
    };
    return dom;
  }
}
