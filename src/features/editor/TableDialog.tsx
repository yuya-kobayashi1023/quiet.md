import { useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import {
  emptyTable,
  formatTable,
  MAX_CELLS,
  parseTable,
  pasteCells,
  resizeTable,
  type Alignment,
  type Cell,
  type TableData,
} from "@/domain/document/table";
import { CloseIcon, PlusIcon } from "@/ui/components/icons";
import { whenNotComposing } from "@/ui/ime";
import { applyTable, type TableTarget } from "./table-edit";
import "./table-dialog.css";

const alignments = [
  ["left", "左揃え", 2],
  ["center", "中央揃え", 5],
  ["right", "右揃え", 8],
] as const;
const limitMessage = "編集できるのは " + MAX_CELLS.toLocaleString("ja-JP") + " セルまでです。";

export function TableDialog({ target, onClose }: { target: TableTarget; onClose: () => void }) {
  const { range, view, doc } = target;
  const [original] = useState(() =>
    range ? parseTable(doc.sliceString(range.from, range.to)) : emptyTable(),
  );
  const [data, setData] = useState(original);
  const [cell, setCell] = useState<Cell>(target.cell ?? { row: 0, column: 0 });
  const [error, setError] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const focusRequest = useRef<Cell | null>(cell);
  const height = data?.rows.length ?? 0;
  const width = data?.align.length ?? 0;

  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    focusRequest.current = target.cell ?? { row: 0, column: 0 };
    return () => el.close();
  }, [target]);

  useLayoutEffect(() => {
    const next = focusRequest.current;
    if (!next) return;
    focusRequest.current = null;
    const input = dialog.current?.querySelector<HTMLInputElement>(
      `[data-cell="${next.row}-${next.column}"]`,
    );
    input?.focus();
    input?.select();
  });

  const move = (next: Cell, model: TableData) => {
    setError("");
    setData(model);
    setCell(next);
    focusRequest.current = next;
  };

  const resize = (axis: "row" | "column", add: boolean) => {
    if (!data) return;
    const next = resizeTable(data, cell, axis, add);
    if (next === data) return setError(limitMessage);
    const last = axis === "row" ? next.rows.length - 1 : next.align.length - 1;
    move({ ...cell, [axis]: Math.min(last, cell[axis] + (add ? 1 : 0)) }, next);
  };

  const align = (value: Alignment) => {
    if (!data) return;
    const next = data.align.slice();
    next[cell.column] = next[cell.column] === value ? null : value;
    move(cell, { ...data, align: next });
  };

  const finish = (commit: boolean) => {
    const changed =
      commit && data && original && (!range || formatTable(data) !== formatTable(original));
    if (changed && data) {
      if (!applyTable(target, data)) {
        setError(
          "本文が更新されたため適用できません。入力内容をコピーして閉じ、表を開き直してください。",
        );
        return;
      }
    }
    dialog.current?.close();
    onClose();
    if (view.dom.isConnected && (changed || !target.cell)) view.focus();
  };

  const onKey = (event: KeyboardEvent<HTMLDialogElement>) => {
    event.stopPropagation();
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") event.preventDefault();
    whenNotComposing<KeyboardEvent<HTMLDialogElement>>((e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        finish(false);
      } else if (e.key === "Enter" && data && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        finish(true);
      } else if (e.target instanceof HTMLInputElement && data) {
        const { row, column } = cell;
        if (e.key === "Enter" || e.key === "ArrowUp" || e.key === "ArrowDown") {
          e.preventDefault();
          const up = e.key === "ArrowUp" || (e.key === "Enter" && e.shiftKey);
          if (e.key === "Enter" && !up && row === height - 1) resize("row", true);
          else move({ row: Math.min(height - 1, Math.max(0, row + (up ? -1 : 1))), column }, data);
        } else if (e.key === "Tab") {
          const index = row * width + column + (e.shiftKey ? -1 : 1);
          if (index < 0 || index >= width * height) return;
          e.preventDefault();
          move({ row: Math.floor(index / width), column: index % width }, data);
        }
      }
    })(event);
  };

  return (
    <dialog
      ref={dialog}
      className="table-dialog"
      aria-labelledby="table-title"
      onKeyDown={onKey}
      onCancel={(e) => {
        e.preventDefault();
        finish(false);
      }}
    >
      <header>
        <h2 id="table-title">{range ? "テーブルを編集" : "テーブルを挿入"}</h2>
        {data && (
          <span className="table-size">
            {width} 列 × {height} 行
          </span>
        )}
        <button className="icon-btn" aria-label="閉じる" onClick={() => finish(false)}>
          <CloseIcon />
        </button>
      </header>
      {data ? (
        <>
          <div className="table-tools">
            <button onClick={() => resize("row", true)} title="選択行の下に追加">
              <PlusIcon />
              行を追加
            </button>
            <button onClick={() => resize("column", true)} title="選択列の右に追加">
              <PlusIcon />
              列を追加
            </button>
            <span className="table-separator" />
            {alignments.map(([value, label, x]) => (
              <button
                key={value}
                aria-label={label}
                title={label}
                aria-pressed={data.align[cell.column] === value}
                onClick={() => align(value)}
              >
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path d={`M2 3h12M${x} 6.4h6M2 9.8h12M${x} 13h6`} />
                </svg>
              </button>
            ))}
            <span className="table-spacer" />
            <button
              className="table-delete"
              onClick={() => resize("row", false)}
              disabled={cell.row === 0}
            >
              行を削除
            </button>
            <button
              className="table-delete"
              onClick={() => resize("column", false)}
              disabled={width === 1}
            >
              列を削除
            </button>
          </div>
          <div className="table-scroll">
            <table aria-label="テーブルの内容">
              <tbody>
                {data.rows.map((values, row) => (
                  <tr key={row}>
                    <th scope="row">{row ? row : "見出し"}</th>
                    {values.map((value, column) => (
                      <td
                        key={column}
                        className={cell.row === row && cell.column === column ? "is-current" : undefined}
                      >
                        <input
                          value={value}
                          data-cell={row + "-" + column}
                          aria-label={(row ? row + " 行目" : "見出し") + " " + (column + 1) + " 列目"}
                          placeholder={row ? undefined : "列 " + (column + 1)}
                          style={{ textAlign: data.align[column] ?? "left" }}
                          onFocus={() => setCell({ row, column })}
                          onChange={(event) => {
                            const rows = data.rows.slice();
                            rows[row] = values.slice();
                            rows[row]![column] = event.target.value;
                            setData({ ...data, rows });
                            setError("");
                          }}
                          onPaste={(event) => {
                            const text = event.clipboardData.getData("text/plain");
                            if (!/[\t\r\n]/.test(text)) return;
                            event.preventDefault();
                            const next = pasteCells(data, { row, column }, text);
                            if (next) move({ row, column }, next);
                            else setError(limitMessage);
                          }}
                        />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      ) : (
        <p role="alert">この表はグリッドで編集できません。{limitMessage} ソース編集をご利用ください。</p>
      )}
      {error && <p role="alert">{error}</p>}
      <footer>
        {data && <span>Tab で横移動　Enter で下へ　Ctrl + Enter で確定</span>}
        <button onClick={() => finish(false)}>キャンセル</button>
        {data && (
          <button className="table-apply" onClick={() => finish(true)}>
            {range ? "適用" : "挿入"}
          </button>
        )}
      </footer>
    </dialog>
  );
}
