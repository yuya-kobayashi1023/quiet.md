/**
 * 保存確認・競合解消・離脱の状態機械（ADR-038 §3、ADR-041、G-063）。
 *
 * 画面に出す状態（`DocumentSession.saveState`）と、原本への照合・退避・書込の進行を分けて持つ。
 * 真偽値フラグを増やさず、単一の直和型（`SaveFlow` / `NoticeWindow`）で全状態を表現する。
 *
 * ```text
 *   idle ──▶ checking ──▶ backing_up ──▶ preparing ──▶ writing ──▶ verifying ──▶ settled ──▶ idle
 *              │  │          │  │           │  │          │          ▲  │
 *              │  └──────────┼──┼───────────┘  │          │          └──┘ (notice 残れば再照合)
 *              │             │  ▼              │          ▼
 *              └────────────▶└▶ rechecking     │        failed ──(収束再照会)──▶ idle
 *                                 │ (書込不可)  ▼
 *                                 ▼           idle (abort)
 *                                idle
 * ```
 *
 * - `checking` / `backing_up` / `preparing` / `writing` / `verifying` は未決着（`isUnsettled`）。
 *   離脱も、今の本文の破棄も確定しない。
 * - `rechecking` / `failed` は書込不可の収束再照会専用状態（`isUnsettled = false`, `isNoting = true`）。
 *   構造上 `preparing` / `writing` へは戻らない。
 * - `checking` / `backing_up` / `preparing`（`resolves != null`）は `target = B` との不一致を
 *   1 度でも観測すると `mismatch` へ記録し、後続の `B` 通知でも消さず `sendWrite` 直前まで維持する。
 * - `NoticeWindow` は 1 照会中の複数版通知（`D → 遅延 C`）や削除（`removed` / `removed_then_changed`）を
 *   遅延通知で上書きしない。
 * - `known.missing === true` は `noteNotice` の冒頭（`sameText` より前）で判定し、通知単体で
 *   `missing` を解除（`external` / `ignore`）しない。
 *
 * 純粋（IO も時計も持たない）。IO は document-service が行う。
 */
import type { DiskRevision, DocumentSession } from "./types";

/** 書けたが、まだ画面にも控えにも無い本文。原本にあっても、次の外部変更で消えうるので数えない。 */
export interface UnseenBody {
  path: string;
  content: string;
  base: DiskRevision | null;
}

/** 照合の鍵。同じ文書でも、読み直したあと・別の操作の応答は別物。 */
export interface FlowKey {
  path: string;
  loadId: number;
  op: number;
}

/** 原本への 1 回の書込（または競合解消の照合・退避・書込）。 */
export interface PendingWrite extends FlowKey {
  /** 原本に書く本文。`composed` のときは、決着するまで画面に出ていない。 */
  content: string;
  /** 受付時に画面に出ていた本文（M）。送信前追記の判定に使う。 */
  shown: string;
  /** 比べる画面で組み立てた本文（部分決定）か。 */
  composed: boolean;
  /** 競合の解消で照合する外部の版 B。ふだんの保存・未確認確認のみなら null。 */
  resolves: DiskRevision | null;
}

/** 照会 1 回ごとの通知観測窓（ADR-041 §2.3）。削除や複数版通知を遅延通知で隠さない。 */
export type NoticeWindow =
  | { kind: "none" }
  | { kind: "single"; revision: DiskRevision }
  | { kind: "multiple"; latest: DiskRevision }
  | { kind: "removed" }
  | { kind: "removed_then_changed"; latest: DiskRevision | null };

export const NO_NOTICE: NoticeWindow = { kind: "none" };

export type SaveFlow =
  | { phase: "idle" }
  | {
      phase: "checking" | "backing_up" | "preparing";
      write: PendingWrite;
      notice: NoticeWindow;
      mismatch: DiskRevision | null;
    }
  | { phase: "writing"; write: PendingWrite; notice: NoticeWindow }
  | { phase: "verifying"; write: PendingWrite; notice: NoticeWindow; written: DiskRevision }
  | { phase: "rechecking" | "failed"; write: PendingWrite; notice: NoticeWindow }
  /** 決着を session と Editor の両方に出した。控えの片付けを待っている。 */
  | { phase: "settled"; write: PendingWrite; written: DiskRevision };

export const IDLE: SaveFlow = { phase: "idle" };

/** 同じ版か（mtime・大きさ・本文のハッシュがすべて同じ）。 */
export function sameRevision(a: DiskRevision, b: DiskRevision): boolean {
  return a.contentHash === b.contentHash && a.modifiedAt === b.modifiedAt && a.size === b.size;
}

type Noting = Extract<SaveFlow, { notice: NoticeWindow }>;
type Unsettled = Exclude<Noting, { phase: "failed" | "rechecking" }>;

export function isNoting(flow: SaveFlow): flow is Noting {
  return isUnsettled(flow) || flow.phase === "failed" || flow.phase === "rechecking";
}

/** 原本への照合・退避・書込が決着していない。離脱も、今の本文の破棄もできない。 */
export function isUnsettled(flow: SaveFlow): flow is Unsettled {
  return (
    flow.phase === "checking" ||
    flow.phase === "backing_up" ||
    flow.phase === "preparing" ||
    flow.phase === "writing" ||
    flow.phase === "verifying"
  );
}

function matches(flow: SaveFlow, key: FlowKey): boolean {
  return (
    flow.phase !== "idle" &&
    flow.write.op === key.op &&
    flow.write.loadId === key.loadId &&
    flow.write.path === key.path
  );
}

export function beginCheck(write: PendingWrite): SaveFlow {
  return { phase: "checking", write, notice: NO_NOTICE, mismatch: null };
}

export function beginBackup(flow: SaveFlow, key: FlowKey): SaveFlow {
  return flow.phase === "checking" && matches(flow, key) ? { ...flow, phase: "backing_up" } : flow;
}

export function beginPrepare(flow: SaveFlow, key: FlowKey): SaveFlow {
  return (flow.phase === "checking" || flow.phase === "backing_up") && matches(flow, key)
    ? { ...flow, phase: "preparing" }
    : flow;
}

/** 原本へ書かずに最新外部版／存否を収束再照会する専用状態へ移す。 */
export function beginRecheck(flow: SaveFlow, key: FlowKey): SaveFlow {
  return (flow.phase === "checking" || flow.phase === "backing_up" || flow.phase === "preparing") &&
    matches(flow, key)
    ? { phase: "rechecking", write: flow.write, notice: flow.notice }
    : flow;
}

export function beginWrite(write: PendingWrite): SaveFlow {
  return { phase: "preparing", write, notice: NO_NOTICE, mismatch: null };
}

/** 送信直前まで `mismatch` と削除観測による送信禁止を構造的に保つ。 */
export function sendWrite(flow: SaveFlow, key: FlowKey): SaveFlow {
  if (flow.phase !== "preparing" || !matches(flow, key)) return flow;
  if (flow.mismatch !== null) return flow;
  if (flow.notice.kind === "removed" || flow.notice.kind === "removed_then_changed") return flow;
  return { phase: "writing", write: flow.write, notice: flow.notice };
}

/** 書けたという応答。画面にはまだ出さない。 */
export function answerWrite(flow: SaveFlow, key: FlowKey, written: DiskRevision): SaveFlow {
  return flow.phase === "writing" && matches(flow, key)
    ? { phase: "verifying", write: flow.write, notice: flow.notice, written }
    : flow;
}

/** 失敗の応答。観測済みの NoticeWindow（削除・保留通知）を捨てずに failed へ引き継ぐ（ADR-041 §2.3）。 */
export function failWrite(flow: SaveFlow, key: FlowKey): SaveFlow {
  return isUnsettled(flow) && matches(flow, key)
    ? { phase: "failed", write: flow.write, notice: flow.notice }
    : flow;
}

/** 覚えた通知観測窓を取り出して `{ kind: "none" }` へ戻す。`mismatch` は消さない。 */
export function takeNotice(flow: SaveFlow, key: FlowKey): { flow: SaveFlow; notice: NoticeWindow } {
  if (!isNoting(flow) || !matches(flow, key) || flow.notice.kind === "none") {
    return { flow, notice: NO_NOTICE };
  }
  return { flow: { ...flow, notice: NO_NOTICE }, notice: flow.notice };
}

export function settled(flow: SaveFlow, key: FlowKey): SaveFlow {
  return flow.phase === "verifying" && matches(flow, key)
    ? { phase: "settled", write: flow.write, written: flow.written }
    : flow;
}

/** 操作の終わり。ほかの操作の状態は消さない。 */
export function finishWrite(flow: SaveFlow, key: FlowKey): SaveFlow {
  return matches(flow, key) ? IDLE : flow;
}

/* ------------------------------------------------------------------ *
 * 通知
 * ------------------------------------------------------------------ */

/** 通知が届いたときに画面が知っている版。 */
export interface KnownRevisions {
  /** 今の本文が元にした版。競合なら、知らせてある外部の版。 */
  current: DiskRevision | null;
  /** 古い控えを開いたときに読んだ原本の版（#76）。 */
  stale: DiskRevision | null;
  conflict: boolean;
  /** 現在 `saveState === "missing"` か（ADR-041 §2.3）。 */
  missing?: boolean;
}

/**
 * - ignore: もう知っている版
 * - hold: 決着・収束再照会中。NoticeWindow に記録したので画面を勝手に上書きしない
 * - recheck: missing 後の再作成確認、または settled で上書きした B そのもの。ディスクへ新規照会する
 * - external: 新しい外部変更として扱う
 */
export type NoticeVerdict = "ignore" | "hold" | "recheck" | "external";

function advanceNotice(prev: NoticeWindow, revision: DiskRevision): NoticeWindow {
  switch (prev.kind) {
    case "none":
      return { kind: "single", revision };
    case "single":
      return sameRevision(prev.revision, revision)
        ? prev
        : { kind: "multiple", latest: revision };
    case "multiple":
      return { kind: "multiple", latest: revision };
    case "removed":
    case "removed_then_changed":
      return { kind: "removed_then_changed", latest: revision };
  }
}

function advanceNoticeForCreate(prev: NoticeWindow): NoticeWindow {
  switch (prev.kind) {
    case "removed":
    case "none":
      return { kind: "removed_then_changed", latest: null };
    case "removed_then_changed":
      return prev;
    case "single":
      return { kind: "removed_then_changed", latest: prev.revision };
    case "multiple":
      return { kind: "removed_then_changed", latest: prev.latest };
  }
}

/** 外部削除の通知。isNoting 中なら必ず `removed` へ上書きする（ADR-041 §2.3）。 */
export function noteDelete(flow: SaveFlow, at: { path: string; loadId: number }): SaveFlow {
  const here = flow.phase !== "idle" && flow.write.path === at.path && flow.write.loadId === at.loadId;
  if (!here || !isNoting(flow)) return flow;
  return { ...flow, notice: { kind: "removed" } };
}

/** 外部作成（`FileWatchEvent::Created`）の通知。版情報を持たないため再作成候補として扱う。 */
export function noteCreate(
  flow: SaveFlow,
  at: { path: string; loadId: number },
  _known?: Pick<KnownRevisions, "missing">,
): { flow: SaveFlow; verdict: "hold" | "recheck" } {
  const here = flow.phase !== "idle" && flow.write.path === at.path && flow.write.loadId === at.loadId;
  if (here && isNoting(flow)) {
    return { flow: { ...flow, notice: advanceNoticeForCreate(flow.notice) }, verdict: "hold" };
  }
  // missing 中はもちろん、非 missing でも Created が届いたら実ディスクへ照会する。
  return { flow, verdict: "recheck" };
}

/** 外部変更の通知。`known.missing` を最優先し、未決着・再照会中は必ず NoticeWindow に記録する。 */
export function noteNotice(
  flow: SaveFlow,
  at: { path: string; loadId: number },
  revision: DiskRevision,
  known: KnownRevisions,
): { flow: SaveFlow; verdict: NoticeVerdict } {
  const here = flow.phase !== "idle" && flow.write.path === at.path && flow.write.loadId === at.loadId;
  const missing = Boolean(known.missing);
  const sameText = (other: DiskRevision | null) => other?.contentHash === revision.contentHash;

  if (here && isNoting(flow)) {
    const notice = advanceNotice(flow.notice, revision);
    const nextFlow: SaveFlow =
      flow.phase === "checking" || flow.phase === "backing_up" || flow.phase === "preparing"
        ? {
            ...flow,
            notice,
            mismatch:
              flow.mismatch ??
              (flow.write.resolves && !sameRevision(revision, flow.write.resolves) ? revision : null),
          }
        : { ...flow, notice };
    // missing 中、または競合照合・退避・収束再照会中（checking / backing_up / rechecking）は
    // 通知単体で画面を上書きせず NoticeWindow 経由で収束させる。
    if (
      missing ||
      flow.phase === "checking" ||
      flow.phase === "backing_up" ||
      flow.phase === "rechecking"
    ) {
      return { flow: nextFlow, verdict: "hold" };
    }
    // preparing / writing / verifying / failed: 見たことのない本文なら決着を待たずに競合として知らせる。
    const familiar = sameText(known.current) || sameText(flow.write.resolves) || sameText(known.stale);
    return { flow: nextFlow, verdict: familiar ? "hold" : "external" };
  }

  // known.missing は sameText より先に評価し、決して external / ignore で欠落を解除しない（ADR-041 §2.3）。
  if (missing) return { flow, verdict: "recheck" };
  if (sameText(known.current)) return { flow, verdict: "ignore" };
  if (here && flow.phase === "settled" && flow.write.resolves && sameRevision(flow.write.resolves, revision)) {
    return { flow, verdict: "recheck" };
  }
  // 古い控えの確認中は、開いたときに読んだ原本と同じ版では状態を替えない。競合になったあとは、知らせた版と比べる。
  if (!known.conflict && sameText(known.stale)) return { flow, verdict: "ignore" };
  return { flow, verdict: "external" };
}

/* ------------------------------------------------------------------ *
 * 決着
 * ------------------------------------------------------------------ */

/** 書けたあとディスクに聞いた結果。通知が無ければ聞かずに `same`。 */
export type DiskCheck =
  | { kind: "same" }
  | { kind: "changed"; revision: DiskRevision }
  /** 読めなかった。違っていたのと同じに扱う（確かめていないのに保存済みにしない）。 */
  | { kind: "unknown"; revision: DiskRevision | null }
  /** 原本が消えた（NOT_FOUND または削除優先で確定）。 */
  | { kind: "missing" }
  /** 削除後の新規照会で実ディスク再作成が確認された。 */
  | { kind: "recreated"; revision: DiskRevision };

export type Settlement =
  /** 保存できた。`edited` なら、書込中の追記が残っている。 */
  | { kind: "saved"; text: string; edited: boolean }
  /**
   * 原本が消えた・外で変わった・確かめられない・書いた本文を画面に出せない。保存済みにしない。
   * `why` は競合の理由、`incoming` は知らせる外部の版（確認不能時は null）。
   */
  | { kind: "missing"; text: string }
  | {
      kind: "conflict";
      why: "shown" | "changed" | "unknown" | "edited";
      text: string;
      incoming: DiskRevision | null;
    };

/** 書けた本文をどう画面に移すかを決める。`text` が書いた本文でなければ、書いた本文は未表示のまま残る（UnseenBody）。 */
export function settleWrite(
  write: PendingWrite,
  written: DiskRevision,
  session: DocumentSession,
  check: DiskCheck,
): Settlement {
  const edited = session.text !== write.shown;
  const text = write.composed && !edited ? write.content : session.text;
  if (check.kind === "missing") return { kind: "missing", text };
  if (check.kind === "recreated") {
    return { kind: "conflict", why: "changed", text, incoming: check.revision };
  }
  if (session.saveState === "missing") return { kind: "missing", text };
  if (check.kind !== "same") {
    return {
      kind: "conflict",
      why: session.saveState === "conflict" ? "shown" : check.kind,
      text,
      incoming: check.revision,
    };
  }
  if (session.saveState === "conflict") return { kind: "conflict", why: "shown", text, incoming: written };
  // 組み立てた本文が原本にあり、画面には決める前の本文への追記がある。どちらかを黙って選ばない。
  if (write.composed && edited) return { kind: "conflict", why: "edited", text, incoming: written };
  return { kind: "saved", text, edited };
}
