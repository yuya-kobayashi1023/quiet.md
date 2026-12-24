/**
 * 変更履歴（ADR-037 §4）。版の一覧（Command Palette の 2 段目）と、選んだ版を今の内容と比べる画面。
 *
 * - 戻すまで原本も Editor も変えない。戻す前に今の内容を `restore` の版に残し、残せなければ戻さない
 * - 戻した本文は 1 回の変更として Editor に入れ、通常の autosave が原本に書く
 * - かたまりごとに選んだ部分だけも戻せる（BOM・改行コードは今の文書のまま）
 * - 結果は支援技術にだけ伝える（ADR-036 §2.1）
 *
 * 入口（Command Palette・Sidebar の Context Menu）から開いたときに読み込む（G-010）。
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { createPortal } from "react-dom";
import { assembleFromModel, type CompareModel } from "@/domain/document/compare-view";
import { countTheirs, toggleChoice, type HunkChoice } from "@/domain/document/conflict-diff";
import { charDelta, formatCharDelta, historyWhen, TRIGGER_LABELS, versionName } from "@/domain/document/history-list";
import type { DocumentSession, HistoryContent, HistoryEntry, HistoryList } from "@/domain/document/types";
import CompareView, { type HunkLabels } from "@/features/compare/CompareView";
import { computeCompare } from "@/features/compare/compute-compare";
import { compositionSettled, showInEditor, type EditorRef } from "@/features/compare/editor-content";
import { documentService, type DocumentState } from "@/services/document-service";
import * as native from "@/services/native-bridge";
import * as historyBridge from "@/services/native-bridge/history";
import { whenNotComposing } from "@/ui/ime";
import "@/features/command-palette/palette.css";
import "./history.css";

/** これより大きい版は、一覧の字数の差を計算しない（開けば比べられる）。 */
const DELTA_MAX_BYTES = 1_000_000;

const LABELS: HunkLabels = {
  mine: "今の内容のまま",
  theirs: "この版の内容に戻す",
  toTheirs: "この部分を戻す",
  toMine: "戻さない",
};

const isBlocked = (session: DocumentSession) =>
  session.saveState === "conflict" ||
  session.saveState === "missing" ||
  session.saveState === "recovered" ||
  session.saveState === "save_error";

interface ChosenVersion {
  /** 開いたときの時刻で固定した呼び名（「3 分前の版」）。 */
  name: string;
  content: HistoryContent;
}

interface HistoryPanelProps {
  /** 開こうとしたときの文書。読み込みを待つ間に替わっていたら開かない。 */
  opened: DocumentState;
  editorView: EditorRef;
  /** Editor の外に持つ Front Matter。戻すときに一緒に替える。 */
  frontmatterPrefix: RefObject<string>;
  /** 支援技術にだけ伝える。 */
  notifyQuiet: (message: string) => void;
  onClose: () => void;
}

export default function HistoryPanel({ opened, editorView, frontmatterPrefix, notifyQuiet, onClose }: HistoryPanelProps) {
  const [path] = useState(() => {
    const { session, loadId } = documentService.store.get();
    const path = opened.session?.path;
    return path && session?.path === path && loadId === opened.loadId ? path : null;
  });
  const [version, setVersion] = useState<ChosenVersion | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  // 文書が替わった・競合の比べる画面が開いたら閉じる（比べる画面は 1 つだけ）。
  const comparing = version != null;
  useEffect(() => {
    const check = () => {
      const { session, compare } = documentService.store.get();
      if (!session || session.path !== path || (comparing && compare)) closeRef.current();
    };
    check();
    return documentService.store.subscribe(check);
  }, [path, comparing]);

  // 一覧や比べる画面にあったフォーカスを、閉じたら Editor へ返す。
  useEffect(
    () => () => {
      requestAnimationFrame(() => {
        if (document.activeElement && document.activeElement !== document.body) return;
        const below = document.querySelector<HTMLElement>(".compare");
        if (below) below.focus({ preventScroll: true });
        else editorView.current?.focus();
      });
    },
    [editorView],
  );

  const onChoose = useCallback((chosen: ChosenVersion) => {
    documentService.closeCompare();
    setVersion(chosen);
  }, []);

  if (!path) return null;
  return version ? (
    <VersionCompare
      path={path}
      version={version}
      editorView={editorView}
      frontmatterPrefix={frontmatterPrefix}
      notifyQuiet={notifyQuiet}
      onAnother={() => setVersion(null)}
      onClose={onClose}
    />
  ) : (
    <VersionList path={path} editorView={editorView} onChoose={onChoose} onClose={onClose} />
  );
}

// ---- 版の一覧 ----

interface VersionListProps {
  path: string;
  editorView: EditorRef;
  onChoose: (version: ChosenVersion) => void;
  onClose: () => void;
}

function VersionList({ path, editorView, onChoose, onClose }: VersionListProps) {
  const [list, setList] = useState<HistoryList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [deltas, setDeltas] = useState<Record<string, string>>({});
  const [index, setIndex] = useState(0);
  const [now] = useState(() => Date.now());
  const listRef = useRef<HTMLDivElement>(null);
  const life = useRef<AbortController | null>(null);
  const request = useRef(0);
  // 字数の差は保存済みの内容と比べる。外で変わった・保存したら求め直す。
  const { subscribe, get } = documentService.store;
  const saved = useSyncExternalStore(subscribe, () => get().session?.revision?.contentHash ?? null);

  useEffect(() => {
    listRef.current?.focus({ preventScroll: true });
    const abort = new AbortController();
    life.current = abort;
    const { signal } = abort;
    void (async () => {
      await compositionSettled(editorView);
      let loaded: HistoryList;
      try {
        loaded = await historyBridge.listHistory(path);
      } catch {
        if (!signal.aborted) setError("変更履歴を読み込めませんでした");
        return;
      }
      if (!signal.aborted) setList(loaded);
    })();
    return () => abort.abort();
  }, [path, editorView]);

  useEffect(() => {
    if (!list) return;
    const abort = new AbortController();
    setDeltas({});
    // 字数の差は手がかりなので、求められなければ出さないだけにする。
    fillDeltas(path, list.entries, abort.signal, (id, delta) => setDeltas((prev) => ({ ...prev, [id]: delta }))).catch(
      () => {},
    );
    return () => abort.abort();
  }, [path, list, saved]);

  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-index="${index}"]`)?.scrollIntoView?.({ block: "nearest" });
  }, [index]);

  const entries = list?.entries ?? [];
  const choose = async (entry: HistoryEntry | undefined) => {
    if (!entry) return;
    const signal = life.current?.signal;
    const id = (request.current += 1);
    const current = () => !signal?.aborted && request.current === id;
    try {
      const content = await historyBridge.readHistoryVersion(path, entry.id);
      if (current()) onChoose({ name: versionName(entry.at, now), content });
    } catch {
      if (current()) setError("この版を読み込めませんでした");
    }
  };

  const messages = [error, list?.incomplete ? "一部の版を残せませんでした" : null].filter((m) => m != null);
  return createPortal(
    <div
      className="palette-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="palette" role="dialog" aria-modal="true" aria-label="変更履歴">
        {messages.length > 0 ? (
          <div id="history-messages" className="history-message">
            {messages.map((message) => (
              <p key={message}>{message}</p>
            ))}
          </div>
        ) : null}
        <div
          ref={listRef}
          className="palette-list history-list"
          role="listbox"
          aria-label="版の一覧"
          aria-describedby={messages.length > 0 ? "history-messages" : undefined}
          aria-busy={!list && !error}
          aria-activedescendant={entries[index] ? `history-${index}` : undefined}
          tabIndex={0}
          onKeyDown={whenNotComposing((e) => {
            if (e.key === "Escape") onClose();
            else if (e.key === "ArrowDown") setIndex((i) => Math.max(0, Math.min(i + 1, entries.length - 1)));
            else if (e.key === "ArrowUp") setIndex((i) => Math.max(i - 1, 0));
            else if (e.key === "Enter") void choose(entries[index]);
            // 一覧のほかに移る先は無い。下の画面へフォーカスを出さない。
            else if (e.key !== "Tab") return;
            e.preventDefault();
            e.stopPropagation();
          })}
        >
          {list && entries.length === 0 ? <p className="palette-empty">まだ版がありません</p> : null}
          {entries.map((entry, i) => (
            <div
              key={entry.id}
              id={`history-${i}`}
              role="option"
              aria-selected={i === index}
              data-index={i}
              className={`palette-row${i === index ? " is-active" : ""}`}
              onMouseEnter={() => setIndex(i)}
              onClick={() => void choose(entry)}
            >
              <span className="history-when">{historyWhen(entry.at, now)}</span>
              <span className="palette-label">{TRIGGER_LABELS[entry.trigger]}</span>
              <span className="palette-hint">{deltas[entry.id]}</span>
            </div>
          ))}
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** 保存済みの今の内容との字数の差を、上の行から 1 つずつ求める。閉じたら止める。 */
async function fillDeltas(
  path: string,
  entries: readonly HistoryEntry[],
  signal: AbortSignal,
  onDelta: (id: string, delta: string) => void,
): Promise<void> {
  const { content: saved } = await native.readDocument(path);
  if (signal.aborted || new TextEncoder().encode(saved).length > DELTA_MAX_BYTES) return;
  for (const { id, size } of entries) {
    if (signal.aborted) return;
    if (size > DELTA_MAX_BYTES) continue;
    try {
      const { content } = await historyBridge.readHistoryVersion(path, id);
      const delta = formatCharDelta(charDelta(await computeCompare(saved, content, signal)));
      if (!signal.aborted) onDelta(id, delta);
    } catch {
      // 読めない版は差を出さない。ほかの版は続ける（AC-S-12）。
    }
  }
}

// ---- 選んだ版と比べる・戻す ----

interface VersionCompareProps extends Omit<HistoryPanelProps, "onClose" | "opened"> {
  path: string;
  version: ChosenVersion;
  onAnother: () => void;
  onClose: () => void;
}

/** 今の内容が外の変更などで替わったら、新しい内容と比べ直す（見せていない内容を戻す相手にしない）。 */
function VersionCompare(props: VersionCompareProps) {
  const [mine, setMine] = useState(() => {
    documentService.syncPendingEdit(true);
    return documentService.session?.text ?? "";
  });
  const [rebuilt, setRebuilt] = useState(0);
  useEffect(() => {
    const check = () => {
      const { session } = documentService;
      if (session?.path !== props.path || session.text === mine) return;
      setMine(session.text);
      setRebuilt((n) => n + 1);
    };
    check();
    return documentService.store.subscribe(check);
  }, [props.path, mine]);
  return <VersionCompareView key={rebuilt} {...props} mine={mine} rebuilt={rebuilt > 0} />;
}

const REBUILT = "今の内容が変わったため、比べ直しました。";

function VersionCompareView({
  version: { name, content },
  mine,
  rebuilt,
  editorView,
  frontmatterPrefix,
  notifyQuiet,
  onAnother,
  onClose,
}: VersionCompareProps & { mine: string; rebuilt: boolean }) {
  const { subscribe, get } = documentService.store;
  const { session } = useSyncExternalStore(subscribe, get, get);
  const [model, setModel] = useState<CompareModel | null>(null);
  const [failed, setFailed] = useState(false);
  const [choices, setChoices] = useState<HunkChoice[]>([]);
  const [current, setCurrent] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState(rebuilt ? REBUILT : undefined);
  const alive = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const onModel = useCallback((m: CompareModel) => {
    setModel(m);
    setChoices(Array.from({ length: m.count }, (): HunkChoice => "mine"));
  }, []);

  const restore = async (part: string | null) => {
    if (busy) return;
    setBusy(true);
    setNotice(undefined);
    try {
      // 未保存の入力は先に保存する。保存できなければ戻さない。
      if (!(await documentService.flush())) return setNotice("今の内容を保存できないため戻せません");
      const base = documentService.session;
      if (!alive.current || !base || base.text !== mine) return;
      try {
        if (!base.revision) throw new Error("基準の版が無い");
        await historyBridge.keepRestoreVersion(base.path, base.revision);
      } catch {
        return setNotice("今の内容を履歴に残せないため戻せません");
      }
      // 残しているあいだに閉じたら、戻すのをやめたとみなす。
      if (!alive.current) return;
      const text = part ?? content.content;
      const restored = documentService.restore(base, {
        text,
        // 部分的に戻すとき・版に記録が無いときは、今の文書の値のまま。
        hasBom: (part == null ? content.hasBom : null) ?? base.hasBom,
        lineEnding: (part == null ? content.lineEnding : null) ?? base.lineEnding,
      });
      if (!restored) return setNotice("今の内容が変わったため戻しませんでした。もう一度選んでください。");
      showInEditor(text, editorView, frontmatterPrefix);
      notifyQuiet(part == null ? `${name}に戻しました` : `${name}から選んだ部分を戻しました`);
      onClose();
    } finally {
      setBusy(false);
    }
  };

  const blocked = !session || isBlocked(session);
  const encodingDiffers =
    session != null &&
    ((content.hasBom ?? session.hasBom) !== session.hasBom ||
      (content.lineEnding ?? session.lineEnding) !== session.lineEnding);
  // 同じかどうかは差分の結果を待たずに文字で決める（計算中・計算できなかったときも同じ版を戻させない）。
  const same = content.content === mine;
  // 差分を見せる前には戻させない。計算できなかったときは、違う版なら全体を戻せる。
  const unseen = model == null && !failed;
  const chosen = countTheirs(choices);
  const reason = content.mixedLineEndings
    ? // 選べるかたまりがあるときだけ部分を案内する（計算中・計算できない・差分が無いときは理由だけ）。
      `この版は改行コードが混ざっているため、全体は戻せません${model?.count ? "。かたまりを選べば戻せます" : ""}`
    : same && encodingDiffers
      ? "文字は同じで、BOM か改行コードだけが違います"
      : undefined;
  return (
    <CompareView
      mine={mine}
      theirs={content.content}
      heading={`${name}と比べています`}
      theirsLabel="この版"
      notice={
        blocked
          ? "今の問題を解いてから戻せます"
          : // 比べ直した知らせで、戻せない理由を隠さない。
            notice === REBUILT && reason
            ? REBUILT + reason
            : (notice ?? reason)
      }
      onModel={onModel}
      onFailed={() => setFailed(true)}
      selection={{
        choices,
        current,
        onToggle: (i) => setChoices((c) => toggleChoice(c, i)),
        onCurrent: setCurrent,
        labels: LABELS,
        disabled: blocked || busy,
      }}
      actions={
        <>
          {model && chosen > 0 ? (
            <button
              type="button"
              disabled={blocked || busy}
              onClick={() => void restore(assembleFromModel(model, choices))}
            >
              選んだ部分を戻す
            </button>
          ) : null}
          <button
            type="button"
            disabled={blocked || busy || unseen || content.mixedLineEndings || (same && !encodingDiffers)}
            onClick={() => void restore(null)}
          >
            この版に戻す
          </button>
          <button type="button" onClick={onAnother}>
            別の版…
          </button>
        </>
      }
      onClose={onClose}
    />
  );
}
