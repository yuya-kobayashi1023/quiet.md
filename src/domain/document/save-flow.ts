/**
 * 保存確認と離脱の状態機械（ADR-038 §3、G-063。PR #117）。
 *
 * 画面に出す状態（`DocumentSession.saveState`）と、原本への未確定の書込を分けて持つ。書けたかどうか・書けたあと
 * 外で変わったかは応答と照合が済むまで分からないので、そのあいだは「決まっていない」をここに置き、決着
 * （`settleWrite`）で初めて画面の状態へ移す。
 *
 * ```text
 *            begin            send             answer            settle          finish
 *   idle ──────────▶ preparing ────▶ writing ────────▶ verifying ────────▶ settled ────────▶ idle
 *                        │ finish       │ fail            ▲  │ 通知が残れば照合し直す
 *                        ▼（中止）      ▼                 └──┘
 *                       idle          failed ── 今の版を聞いて知らせる ── finish ──▶ idle
 * ```
 *
 * - preparing / writing / verifying は未確定（`isUnsettled`）。この間は文書を離れられず、今の本文を捨てる許可も確定しない
 * - 未確定のあいだに届いた通知は、書込の前に起きたのか後に起きたのか区別できない。どの版の通知でも捨てずに覚え
 *   （`noteNotice`）、書けたあとディスクに聞く（「知っている版だから無視」を未確定のあいだは決してしない）
 * - 不変条件: 書けたが画面に出ていない本文（`UnseenBody`）は、画面に出すか控えに残すまで捨てない。書けたときに生まれ、
 *   消えるのはその 2 つだけ。どの決着（保存済み・競合・削除・例外）を通ったかには依存しない。残っているあいだは
 *   競合を終えられない
 * - failed は書込が断られたあと。画面に出ていない本文は無いので、今の本文を捨ててよい。知らせる版を調べている
 *   あいだの通知は、調べた結果より新しいので覚える
 * - 応答と通知は、パス・読込世代（loadId）・操作 ID で照合する。合わなければ状態を変えない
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

/** 原本への 1 回の書込。 */
export interface PendingWrite extends FlowKey {
  /** 原本に書く本文。`composed` のときは、決着するまで画面に出ていない。 */
  content: string;
  /** 書き始めたときに画面に出ていた本文。 */
  shown: string;
  /** 比べる画面で組み立てた本文（部分決定）か。 */
  composed: boolean;
  /** 競合の解消で照合する外部の版 B。ふだんの保存なら null。 */
  resolves: DiskRevision | null;
}

export type SaveFlow =
  | { phase: "idle" }
  | { phase: "preparing" | "writing"; write: PendingWrite; notice: DiskRevision | null }
  | { phase: "failed"; write: PendingWrite; notice: DiskRevision | null }
  /** 書けた（`written`）が、画面にはまだ出していない。 */
  | { phase: "verifying"; write: PendingWrite; notice: DiskRevision | null; written: DiskRevision }
  /** 決着を session と Editor の両方に出した。控えの片付けを待っている。 */
  | { phase: "settled"; write: PendingWrite; written: DiskRevision };

export const IDLE: SaveFlow = { phase: "idle" };

/** 同じ版か（mtime・大きさ・本文のハッシュがすべて同じ）。 */
export function sameRevision(a: DiskRevision, b: DiskRevision): boolean {
  return a.contentHash === b.contentHash && a.modifiedAt === b.modifiedAt && a.size === b.size;
}

type Noting = Extract<SaveFlow, { notice: DiskRevision | null }>;
type Unsettled = Exclude<Noting, { phase: "failed" }>;

function isNoting(flow: SaveFlow): flow is Noting {
  return isUnsettled(flow) || flow.phase === "failed";
}

/** 原本への書込が決着していない。離脱も、今の本文の破棄もできない。 */
export function isUnsettled(flow: SaveFlow): flow is Unsettled {
  return flow.phase === "preparing" || flow.phase === "writing" || flow.phase === "verifying";
}

function matches(flow: SaveFlow, key: FlowKey): boolean {
  return (
    flow.phase !== "idle" &&
    flow.write.op === key.op &&
    flow.write.loadId === key.loadId &&
    flow.write.path === key.path
  );
}

export function beginWrite(write: PendingWrite): SaveFlow {
  return { phase: "preparing", write, notice: null };
}

export function sendWrite(flow: SaveFlow, key: FlowKey): SaveFlow {
  return flow.phase === "preparing" && matches(flow, key) ? { ...flow, phase: "writing" } : flow;
}

/** 書けたという応答。画面にはまだ出さない。 */
export function answerWrite(flow: SaveFlow, key: FlowKey, written: DiskRevision): SaveFlow {
  return flow.phase === "writing" && matches(flow, key) ? { ...flow, phase: "verifying", written } : flow;
}

/** 失敗の応答。ここまでに届いた通知は、これから聞く版より古いので捨てる。 */
export function failWrite(flow: SaveFlow, key: FlowKey): SaveFlow {
  return isUnsettled(flow) && matches(flow, key) ? { phase: "failed", write: flow.write, notice: null } : flow;
}

/** 覚えた通知を取り出す。これからディスクを読むので、読んでいるあいだに届いた通知と区別する。 */
export function takeNotice(flow: SaveFlow, key: FlowKey): { flow: SaveFlow; notice: DiskRevision | null } {
  if (!isNoting(flow) || !matches(flow, key) || !flow.notice) return { flow, notice: null };
  return { flow: { ...flow, notice: null }, notice: flow.notice };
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
}

/**
 * - ignore: もう知っている版
 * - hold: 書込の前か後か分からない。覚えてあるので、画面は変えずに決着を待つ
 * - recheck: 競合の解消で上書きした B そのもの。遅れて届いた重複か、書き戻されたかをディスクに聞く
 * - external: 新しい外部変更として扱う
 */
export type NoticeVerdict = "ignore" | "hold" | "recheck" | "external";

/** 外部変更の通知。未確定のあいだは必ず覚える。画面に出すかどうかは `verdict` で分ける。 */
export function noteNotice(
  flow: SaveFlow,
  at: { path: string; loadId: number },
  revision: DiskRevision,
  known: KnownRevisions,
): { flow: SaveFlow; verdict: NoticeVerdict } {
  const here = flow.phase !== "idle" && flow.write.path === at.path && flow.write.loadId === at.loadId;
  const sameText = (other: DiskRevision | null) => other?.contentHash === revision.contentHash;
  if (here && isNoting(flow)) {
    // 見たことのない本文なら、決着を待たずに競合として知らせる。決着のときに必ずもう一度ディスクに聞く。
    const familiar = sameText(known.current) || sameText(flow.write.resolves) || sameText(known.stale);
    return { flow: { ...flow, notice: revision }, verdict: familiar ? "hold" : "external" };
  }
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
  | { kind: "unknown"; revision: DiskRevision };

export type Settlement =
  /** 保存できた。`edited` なら、書込中の追記が残っている。 */
  | { kind: "saved"; text: string; edited: boolean }
  /**
   * 原本が消えた・外で変わった・確かめられない・書いた本文を画面に出せない。保存済みにしない。
   * `why` は競合の理由、`incoming` は知らせる外部の版。
   */
  | { kind: "missing"; text: string }
  | {
      kind: "conflict";
      why: "shown" | "changed" | "unknown" | "edited";
      text: string;
      incoming: DiskRevision;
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
