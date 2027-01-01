/**
 * Document service。
 *
 * Save transaction を統括する（architecture.md §8）。
 * Editor コンポーネントは直接 write しない。
 *
 * 最重要の制約（U-008）:
 * **保存は memory → disk の一方通行。ここから Editor の state へ書き戻さない。**
 * 書き戻すとカーソル・選択・スクロールが飛ぶ。
 */

import * as native from "@/services/native-bridge";
import { NativeError, type NativeErrorCode } from "@/domain/document/errors";
import type {
  DiskRevision,
  DocumentProblem,
  DocumentSession,
  LineEnding,
  RecoverySnapshot,
} from "@/domain/document/types";
import { titleOf } from "@/domain/document/types";
import {
  IDLE,
  NO_NOTICE,
  answerWrite,
  beginBackup,
  beginCheck,
  beginPrepare,
  beginRecheck,
  beginWrite,
  failWrite,
  finishWrite,
  isNoting,
  isUnsettled,
  noteCreate,
  noteDelete,
  noteNotice,
  sameRevision,
  sendWrite,
  settleWrite,
  settled,
  takeNotice,
  type DiskCheck,
  type FlowKey,
  type NoticeWindow,
  type PendingWrite,
  type SaveFlow,
  type UnseenBody,
} from "@/domain/document/save-flow";
import { Store } from "@/services/store";

/** U-008: 最終入力から 700ms。 */
export const AUTOSAVE_DELAY = 700;
/** Crash recovery 用の snapshot 間隔（U-014）。 */
const RECOVERY_INTERVAL = 4000;
/** 比べる画面を開くのをあきらめるまで。このあいだ Editor は読み取り専用なので、応答が返らなくても必ず外す。 */
export const COMPARE_TIMEOUT = 10_000;

export interface DocumentState {
  session: DocumentSession | null;
  /** 外部変更を検知したが、まだユーザーが選択していない状態の相手側の内容。 */
  incoming: { revision: DiskRevision } | null;
  /**
   * 本文をディスクから読み込んだ回数。開いたとき・外部変更で読み直したとき・
   * conflict を「ディスクから再読込」で解いたときに増える。自分の編集や保存では増えない。
   *
   * Editor は外から text を流し込まない（U-008）ので、読み直した本文はこれを key にして
   * Editor を作り直すことで反映する。
   */
  loadId: number;
  /**
   * 比べる画面で組み立てた本文を書いていて、まだ Editor に出していない。このあいだ Editor は読み取り専用にする
   * （いまの本文はこれから置き換わる）。決着すると、Editor への反映と同じ同期区間で外れる。
   */
  deciding?: boolean;
  /**
   * 比べる画面を開き始めてから閉じるまで。競合のあいだ、これがあれば Editor は読み取り専用にする。
   * `view` は見せている版（読み込み中の最初の 1 回は無い）。文書が替わる・読み直すと、session と一緒に消える。
   */
  compare?: { seq: number; view?: CompareSession } | undefined;
}

/** 見せている比較。`seq` は作り直すたびに替わる。 */
export interface CompareSession {
  seq: number;
  versions: ConflictCompare;
  /** 見出しの下に出す一文（作り直したとき）。 */
  notice?: string;
}

const EMPTY: DocumentState = { session: null, incoming: null, loadId: 0 };

/** 競合の解消で行う保存。revision は照合した外部の版 B（基準版にはしない）。 */
interface ConflictResolution {
  session: DocumentSession;
  revision: DiskRevision;
  /** 上書きの前に B を履歴に必ず残す（ADR-038 §3）。 */
  keepExternal?: boolean;
  /**
   * 比べる画面で組み立てた本文（部分的な取り込み。ADR-038 §3）。原本にはこれを書き、成功するまで session.text は変えない。
   * 省くと session.text を書く（「自分の変更を残す」）。
   */
  content?: string;
  /** 組み立てた本文を画面に出す。決着と同じ同期区間で呼ぶ。 */
  show?: ShowDecided;
}

/**
 * 部分的な取り込みの結果を Editor に入れる（同期）。session が結果になった瞬間に Editor もそろえ、
 * 「session は結果、Editor は決める前の本文」で入力を受け付ける隙を作らない（PR #117 の f198554 への独立レビュー P1）。
 */
export type ShowDecided = (content: string) => void;

/** 比べる画面を開くときに固定する 2 つの版（ADR-038 §3 / §4）。 */
export interface ConflictCompare {
  path: string;
  /** 開いた瞬間に同期した自分の本文。 */
  mine: string;
  /** 比べ始めたときの外部の版 B の本文。 */
  theirs: string;
  /** B。比べる画面からの決定はこの版に対してだけ行う。 */
  revision: DiskRevision;
}

/**
 * 比べる画面からの決定の結果。
 * - resolved: 決めたとおりに解消した
 * - changed: B 以降にディスクが変わったので何もしなかった（差分を作り直して選び直させる。AC-T-8）
 * - unresolved: 退避・記録・書き込みのどれかが失敗した、または決める前に文書が替わった。競合のまま
 */
export type ConflictOutcome = "resolved" | "changed" | "unresolved";

export interface ConflictDecision {
  outcome: ConflictOutcome;
  /**
   * 部分的な取り込みで原本に書いた結果が、いまの本文になっていれば返す。Editor へは決着のときに `show` で入れてあり、
   * これは確認用。書いたあとに外部変更で読み直した・追記したときは null（PR #117 レビュー P0）。
   */
  apply: string | null;
}

/** 保存のあとディスクを確かめられなかったときの banner の文言。保存済みとは扱わない。 */
export const UNVERIFIED_MESSAGE = "保存したあと、ファイルの今の内容を確かめられませんでした。差分を見て、残す内容を選んでください。";
/** 保存のあと、応答が返る前に外で書き戻されたときの banner の文言。 */
export const WRITTEN_BACK_MESSAGE = "保存したあと、ファイルが外で変更されました。差分を見て、残す内容を選んでください。";

const COMPARE_TIMEOUT_MESSAGE = "ファイルの今の内容を読み込めないため、差分を開けませんでした。";

const NOT_KEPT_MESSAGE = "ファイルの今の内容を退避できないため、上書きしませんでした。";
const EXTERNAL_CHANGED_MESSAGE = "このファイルはエディタの外で変更されました。";
const EXTERNAL_DELETED_MESSAGE = "このファイルはエディタの外で削除されました。";
const CONFIRMED_DISK_MESSAGE = "ファイルの現在の内容を確認しました。もう一度選んでください。";
const CONFIRM_FAILED_MESSAGE = "ファイルの今の内容を確かめられないため、決めませんでした。";
/** 収束再照会・重複 B 通知再照合の上限回数（ADR-041 §2.3）。 */
const MAX_RECHECK = 3;

type RevisionRead =
  | { kind: "ok"; revision: DiskRevision }
  | { kind: "not_found" }
  | { kind: "error"; error: NativeError };

interface KeepMineAcceptance {
  path: string;
  loadId: number;
  session: DocumentSession;
  conflictEpoch: number;
  deleteEpoch: number;
  target: DiskRevision | null;
}

function sameOptionalRevision(a: DiskRevision | null, b: DiskRevision | null): boolean {
  return a == null || b == null ? a === b : sameRevision(a, b);
}

async function readDiskRev(path: string): Promise<RevisionRead> {
  try {
    return { kind: "ok", revision: await native.documentRevision(path) };
  } catch (raw) {
    const error = raw instanceof NativeError ? raw : new NativeError("IO_ERROR");
    return error.code === "NOT_FOUND" ? { kind: "not_found" } : { kind: "error", error };
  }
}

const isRemovedWin = (w: NoticeWindow) => w.kind === "removed" || w.kind === "removed_then_changed";
const hasChangeWin = (w: NoticeWindow) => w.kind !== "none" && w.kind !== "removed";
const diffWin = (w: NoticeWindow, target: DiskRevision) =>
  w.kind === "multiple" || (w.kind === "single" && !sameRevision(w.revision, target));
const convergedWin = (w: NoticeWindow, rev: DiskRevision) =>
  w.kind === "none" || (w.kind === "single" && sameRevision(w.revision, rev));

/** B 以降に外で変わったときの見出しと banner の文言（ADR-038 §3）。 */
export const CONFLICT_CHANGED_MESSAGE = "ファイルが外で再び変更されました。もう一度選んでください。";

/** 決めた内容を書いているあいだに追記されたときの文言。決めた内容はファイルに、追記は画面にある。 */
export const EDITED_WHILE_DECIDING_MESSAGE =
  "決めた内容を保存しているあいだに本文が変わりました。もう一度選んでください。";

/** 外部の版を履歴に残せなかった理由（ADR-038 §3）。それ以外のエラーなら undefined。 */
function externalNotKept(code: NativeErrorCode): DocumentProblem["notKept"] {
  if (code === "EXTERNAL_TOO_LARGE") return "too_large";
  if (code === "EXTERNAL_NOT_KEPT") return "failed";
  return undefined;
}

/** 復元の banner の文言（ADR-035）。file-lifecycle.md §14 の "Recovered unsaved changes"。 */
export const RECOVERED_MESSAGE =
  "前回保存されなかった変更を復元しました。選ぶまでファイルには書き込みません。";
const RECOVERED: DocumentProblem = { kind: "recovered", message: RECOVERED_MESSAGE };
/**
 * 復元した本文が元にした版から、原本が変わっていたとき（#76）。保存済みの新版より古い控えか、
 * 落ちている間に外で変更されたかは区別できないので、どちらでも保存は競合として扱う。
 */
/**
 * 古い控えを保存しようとして競合したとき（#76）。「自分の変更を残す」はファイルの版を退避してから上書きする。
 */
export const STALE_CONFLICT_MESSAGE =
  "ファイルには新しい版が保存されています。この復元した内容は、その版より古いものです。";
/** v0.1.9 の控えで原本の方が新しいときの基準版。どの版とも一致しないので、保存は必ず競合になる。 */
const UNKNOWN_BASE = (savedAt: number): DiskRevision => ({ modifiedAt: savedAt, size: 0, contentHash: "" });
export const RECOVERED_STALE_MESSAGE =
  "前回保存されなかった変更を復元しました。ファイルはその後に変更されています。選ぶまでファイルには書き込みません。";
const RECOVERED_STALE: DocumentProblem = { kind: "recovered", message: RECOVERED_STALE_MESSAGE };
const recoveredProblem = (stale: boolean) => (stale ? RECOVERED_STALE : RECOVERED);
/** 保存前に復元用の snapshot を更新できなかったときの警告。保存そのものは続ける。 */
export const RECOVERY_WARNING = "復元用の控えを更新できませんでした。ファイルへの保存は続けます";

interface DocumentServiceHost {
  readonly store: Store<DocumentState>;
  flow: SaveFlow;
  unseen: UnseenBody | null;
  snapshotMayExist: boolean;
  clearTimers(): void;
  keepUnseen(): Promise<boolean>;
  writeLatest(path: string): Promise<string | undefined>;
  syncPendingEdit(scheduleSave: boolean): void;
  flush(): Promise<boolean>;
  save(): Promise<void>;
  handleExternalChange(path: string, revision: DiskRevision): Promise<void>;
  keepMine(expected?: DiskRevision): Promise<ConflictOutcome>;
  closeCompare(): void;
  reloadFromDisk(expected?: DiskRevision): Promise<void>;
}

function initDocumentService(self: DocumentServiceHost) {


  let autosaveTimer: ReturnType<typeof setTimeout> | null = null;
  let recoveryTimer: ReturnType<typeof setTimeout> | null = null;
  let saveChain: Promise<unknown> = Promise.resolve();
  let recoveryChain: Promise<void> = Promise.resolve();
  // 削除が成功を返しても消えていないことがある（#76 の障害注入）。削除を依頼しただけでは false にせず、
  // 次の保存の前に読み直して確かめる。
  /** 「ファイルの内容に戻す」で捨てた本文と、その本文が元にした版。「元に戻す」で版ごと戻す（#76）。 */
  /** 開いたときに readRecoverySnapshot に失敗した文書パス。未読込の旧 live 控えを黙って上書きしないため退避してから書く。 */
  let unreadSnapshotPath: string | null = null;
  let lastDiscarded: { path: string; text: string; revision: DiskRevision | null } | null = null;
  /**
   * 原本より古い版を元にした本文を開いている（#76）。disk は開いたときの原本の版。
   * 同じ版の通知で競合にしない・競合の文言・「自分の変更を残す」の退避に使う。読込し直すと loadId で外れる。
   */
  let stale: { path: string; loadId: number; disk: DiskRevision } | null = null;
  let openRequest = 0;
  let compareSeq = 0;
  let reloadRequest = 0;
  /** 外部変更の通知で始めた最後の読み直し。 */
  let externalReload: Promise<void> = Promise.resolve();
  let lastNotification: { revision: DiskRevision } | null = null;
  /**
   * 原本への書込の状態機械（domain/document/save-self.flow.ts）。画面の saveState とは別に、書けたかどうか・書けたあと
   * 外で変わったかが決まるまでの本文と通知を持つ。書込は saveChain で直列なので、同時に 1 つしかない。
   */
  let ops = 0;
  /** 競合・削除・切替・再読込・終了のたびに進める単調増加世代カウンタ（ADR-041 §2.1）。 */
  let conflictEpoch = 0;
  /** 外部削除通知・原本 NOT_FOUND 確定のたびに進める単一の削除世代カウンタ（ADR-041 §2.3）。 */
  let deleteEpoch = 0;
  /** missing 後の再作成候補（Created / Changed 通知）の連番と最新候補。外部削除で消す。 */
  let recreateSeq = 0;
  let recreateCandidate: { path: string; loadId: number; seq: number; retryEpoch: number } | null = null;
  /** 進行中の keepMine 受付スナップショットと Promise（二重押下の合流・失効判定。ADR-041 §2.1）。 */
  let activeKeepMine: (KeepMineAcceptance & { promise: Promise<ConflictOutcome> }) | null = null;
  /**
   * 書けたが画面に出ていない本文（不変条件は save-self.flow.ts）。生まれるのは書けた応答の 1 か所、
   * 消すのは画面に出したとき（publishWritten の reveal）と控えに残したとき（keepUnseen）だけ。
   */
  /**
   * 開いている途中の open() ごとの、読み込み中にその文書へ最後に届いた通知（変更の版・削除）。
   * 読んだ版と違えば、公開する前に読み直す。ほかのファイルの通知や、同じ文書を続けて開いた別の open() の
   * 後始末で失わない（PR #117 再々々々レビュー P1）。
   */
  let opening = new Set<{ path: string; missed: DiskRevision | "removed" | null }>();
  let loads = 0;
  let renaming: Promise<void> | null = null;
  let autosave = true;
  let recoveryWarning: ((message: string) => void) | null = null;
  /**
   * Editor が IME 変換中や確定直後の同期待ちで未送信の変更を持っている状態。
   * 変換中の毎打鍵で全文シリアライズせずに dirty 保護（外部変更時の自動再読込抑止・
   * 切替/保存/競合時の取り込み）を行うために使う。
   */
  let pendingEdit: {
    path: string;
    loadId: number;
    readText: () => string;
    wasClean: boolean;
  } | null = null;


  function staleFor(session: DocumentSession): DiskRevision | null {
    return stale?.path === session.path && stale.loadId === self.store.get().loadId
      ? stale.disk
      : null;
  }

  function hasPendingEditFor(path: string): boolean {
    return (
      pendingEdit != null &&
      pendingEdit.path === path &&
      pendingEdit.loadId === self.store.get().loadId
    );
  }

  async function openOnce(
    path: string,
    request: number,
    pending: { missed: DiskRevision | "removed" | null },
  ): Promise<boolean | "again"> {
    if (!(await self.flush()) || request !== openRequest) return false;
    if (self.store.get().session?.path === path) return true;
    pending.missed = null;
    const doc = await native.readDocument(path);
    const { snapshot, unreadable } = await queueRecovery(() => findRecovery(doc.path, doc.content));
    // IO の間も編集できる。最後に選んだ文書だけを、保存完了後に反映する。
    if (request !== openRequest || !(await self.flush())) return false;
    if (request !== openRequest || !canLeave()) return false;
    if (!(await park()) || request !== openRequest) return false;
    self.clearTimers();
    pendingEdit = null;
    unreadSnapshotPath = unreadable ? doc.path : null;
    self.snapshotMayExist = snapshot != null || unreadable;
    const recovered = snapshot == null || snapshot.content === doc.content ? null : snapshot;
    // 控えが元にした版から原本が変わっていたら、復元した本文はその版を基準に保存する。
    // Ctrl+S（復元の承認）でも保存は競合になり、保存済みの新版や外の変更を上書きしない（#76）。
    // 版情報の無い v0.1.9 の控えは、控えを書いた後に原本が更新されていれば同じく古いものとして扱う。
    const base =
      recovered == null
        ? null
        : recovered.base ??
          (recovered.savedAt < doc.revision.modifiedAt ? UNKNOWN_BASE(recovered.savedAt) : null);
    const isStale = base != null && base.contentHash !== doc.revision.contentHash;
    // 公開する直前（同期）に、読んでいる間に届いた通知を確かめる。読んだ版と違えば公開せずに読み直す。
    // 消えていれば読み直しが NOT_FOUND になる（削除のあとすぐ作り直されていれば、その版を開く）。
    const { missed } = pending;
    if (missed === "removed" || (missed && !sameRevision(missed, doc.revision))) return "again";
    stale = isStale ? { path: doc.path, loadId: loads + 1, disk: doc.revision } : null;
    conflictEpoch += 1;
    recreateCandidate = null;
    self.store.set({
      loadId: ++loads,
      session: {
        path: doc.path,
        filename: doc.filename,
        title: titleOf(doc.filename),
        text: recovered?.content ?? doc.content,
        hasBom: doc.hasBom,
        lineEnding: doc.lineEnding,
        revision: isStale ? base : doc.revision,
        saveState: recovered != null ? "recovered" : "clean",
        problem: recovered != null ? recoveredProblem(isStale) : null,
      },
      incoming: null,
    });
    return true;
  }

  /** 定期書込が退避や保存後の削除を追い越して古い版を復活させないよう、順番に処理する。 */
  function queueRecovery<T>(operation: () => Promise<T>): Promise<T> {
    const result = recoveryChain.then(operation);
    recoveryChain = result.then(() => {}, () => {});
    return result;
  }

  /**
   * 前回クラッシュしたときの未保存の本文（U-014 / ADR-035）。
   *
   * ディスクと同じ中身なら守るものが無いので、黙って片付ける。
   * 読めなくても文書は開く（recovery は補助機能）。
   */
  async function findRecovery(
    path: string,
    disk: string,
  ): Promise<{ snapshot: RecoverySnapshot | null; unreadable: boolean }> {
    let snapshot: RecoverySnapshot | null;
    try {
      snapshot = await native.readRecoverySnapshot(path);
    } catch {
      return { snapshot: null, unreadable: true };
    }
    if (!snapshot) return { snapshot: null, unreadable: false };
    if (snapshot.content === disk) {
      await native.clearRecoverySnapshot(path).catch(() => {});
    }
    return { snapshot, unreadable: false };
  }

  /** `base` は本文が元にしたディスクの版（session.revision）。再起動後の保存の照合に使う（#76）。 */
  async function writeSnapshot(path: string, content: string, base: DiskRevision | null): Promise<void> {
    if (unreadSnapshotPath === path) {
      await native.discardRecoverySnapshot(path);
      unreadSnapshotPath = null;
    }
    self.snapshotMayExist = true;
    return native.writeRecoverySnapshot(path, content, base);
  }

  /**
   * まだ保存できていない今の本文を、定期書込を待たずに live の snapshot へ書く。queueRecovery の中から呼ぶ。
   * 書けなければ次の周期で書き直す（recovery は補助機能なので、呼び出し元の処理は止めない）。
   * 書こうとした本文を返す。
   */
  async function writeLatestImpl(path: string): Promise<string | undefined> {
    const latest = self.store.get().session;
    if (latest?.path !== path || latest.saveState === "clean") return;
    await writeSnapshot(path, latest.text, latest.revision).catch(() => {
      recoveryWarning?.(RECOVERY_WARNING);
      scheduleRecovery();
    });
    return latest.text;
  }

  /**
   * 保存できたので控えを消す。順番や応答を待つあいだに保存済みでなくなったら（追記・外での削除）、控えは今の原稿の
   * ものなので、消さないか書き直す。
   */
  function clearSaved(path: string): Promise<void> {
    return queueRecovery(async () => {
      const cur = self.store.get().session;
      if (cur?.path === path && cur.saveState !== "clean") return;
      if (unreadSnapshotPath === path) {
        await native.discardRecoverySnapshot(path);
        unreadSnapshotPath = null;
      } else {
        await native.clearRecoverySnapshot(path);
      }
      await self.writeLatest(path);
    }).catch(() => {});
  }

  /**
   * 画面に出ていない書けた本文を `discarded/` に残す。queueRecovery の中から呼ぶ。live の控えには触れない
   * （live に置くのは今の画面の原稿だけ。途中で落ちても原稿を失わない。ADR-040）。
   * 残せなければ持ち続けて次の周期でやり直し、false を返す（呼び出し元は競合を終えない）。
   */
  async function keepUnseenImpl(): Promise<boolean> {
    const cur = self.unseen;
    // 決着するまでは、これから画面に出るかもしれない。
    if (!cur || isUnsettled(self.flow)) return true;
    try {
      await native.setAsideBody(cur.path, cur.content, cur.base);
      self.unseen = null;
    } catch {
      recoveryWarning?.(RECOVERY_WARNING);
      scheduleRecovery();
    }
    return !self.unseen;
  }

  /**
   * 復元した本文は、選ぶまでディスクへ書かない代わりに、文書を離れても snapshot に残す。
   * 次に開いたときにもう一度出す（ADR-035）。残せなければ離れない。
   */
  async function park(): Promise<boolean> {
    const session = self.store.get().session;
    if (session?.saveState !== "recovered") return true;
    try {
      await queueRecovery(async () => {
        // 待っている間に「ファイルの内容に戻す」が完了したら復元候補を作り直さない。
        if (self.store.get().session === session) {
          await writeSnapshot(session.path, session.text, session.revision);
        }
      });
    } catch {
      if (self.store.get().session === session) {
        patchSession({
          problem: { kind: "recovered", message: "復元した内容を退避できません。ファイルには書き込んでいません。" },
        });
      }
      return false;
    }
    // 書いている間に入力されたら、その版はまだ snapshot に無い。
    return self.store.get().session === session && canLeave();
  }

  function canLeave(): boolean {
    const cur = self.store.get().session;
    return (
      !renaming &&
      !isUnsettled(self.flow) &&
      (!cur ||
        ((cur.saveState === "clean" || cur.saveState === "recovered") &&
          !hasPendingEditFor(cur.path)))
    );
  }

  function finishClose(): boolean {
    ++openRequest;
    conflictEpoch += 1;
    recreateCandidate = null;
    unreadSnapshotPath = null;
    self.clearTimers();
    pendingEdit = null;
    self.store.set(EMPTY);
    return true;
  }

  /**
   * ユーザーが手元の本文を捨てた。snapshot は消さずに退避する（ADR-035）。
   * 最後の入力がまだ snapshot に無いこともあるので、先に今の本文で書き直す。
   * 終了・再読込の確定までを同じキューに入れ、後続の即時・定期書込が旧版を復活させる隙を作らない。
   *
   * 原本へ書いている途中なら、先に決着を待つ。応答が返るまでは、もう原本に書けたかもしれない本文（部分決定の M）が
   * 画面に出ていない。今見えている本文への破棄の許可を M に流用しない。決着すると session は必ず新しくなるので、
   * 捨てずに戻り、新しい本文で選び直させる（PR #117。保存の後始末も同じキューを使うので、キューに入る前に待つ）。
   *
   * `keepLive` は部分的な取り込みの前の退避。まだ何も捨てていないので、live の控えは原稿のまま残して写しを退避する。
   */
  async function setAside(
    session: DocumentSession,
    commit: (unchanged: () => boolean) => boolean | Promise<boolean>,
    keepLive = false,
  ): Promise<boolean> {
    while (isUnsettled(self.flow)) await saveChain;
    return queueRecovery(async () => {
      // conflict / recovered 中の IME 入力は、同期するまで session の参照が変わらない。
      const unchanged = () => {
        if (self.store.get().session !== session) return false;
        self.syncPendingEdit(true);
        return self.store.get().session === session;
      };
      if (!unchanged()) return false;
      if (!(await self.keepUnseen())) throw new NativeError("IO_ERROR");
      await writeSnapshot(session.path, session.text, session.revision);
      if (!unchanged()) return false;
      let committed = false;
      try {
        if (keepLive) await native.setAsideBody(session.path, session.text, session.revision);
        else {
          await native.discardRecoverySnapshot(session.path);
          self.snapshotMayExist = false;
        }
        committed = unchanged() && (await commit(unchanged));
        return committed;
      } finally {
        // 退避後に追記や IME 入力・外部変更が見つかって中止した、または失敗した（失敗の応答でも退避は済んで
        // いることがある）。live の snapshot は空かもしれないので、定期書込を待たずに残す。
        if (!committed) await self.writeLatest(session.path);
      }
    });
  }

  function cancelAutosave(): void {
    if (autosaveTimer) clearTimeout(autosaveTimer);
    autosaveTimer = null;
  }

  function scheduleAutosave(): void {
    const { session } = self.store.get();
    if (!autosave || session?.saveState !== "dirty") return;
    cancelAutosave();
    autosaveTimer = setTimeout(() => {
      void enqueueSave();
    }, AUTOSAVE_DELAY);
  }

  function scheduleRecovery(): void {
    if (recoveryTimer) return;
    recoveryTimer = setTimeout(() => {
      recoveryTimer = null;
      const { session } = self.store.get();
      if (session && session.saveState !== "clean") {
        void queueRecovery(async () => {
          await self.keepUnseen();
          if (self.store.get().session === session) {
            await writeSnapshot(session.path, session.text, session.revision);
          }
        }).catch(() => {
          // recovery は補助機能。失敗しても本編集を止めない。ただし次の入力を待たずに、次の周期でもう一度書く
          // （書けないまま入力が止まると、控えが無いままになる。G-063 のモデル検査で見つけた）。
          const cur = self.store.get().session;
          if (cur?.path === session.path && cur.saveState !== "clean") scheduleRecovery();
        });
      }
    }, RECOVERY_INTERVAL);
  }

  function clearTimersImpl(): void {
    cancelAutosave();
    if (recoveryTimer) clearTimeout(recoveryTimer);
    recoveryTimer = null;
  }

  function enqueueSave(backup?: ConflictResolution): Promise<void> {
    const run = async () => {
      if (renaming) await renaming.catch(() => {});
      if (backup) {
        // 画面に出ていない書けた本文を控えに残せないうちは、競合を終えない。
        if (self.unseen && !(await queueRecovery(() => self.keepUnseen()))) {
          if (self.store.get().session?.saveState === "conflict") {
            patchSession({ problem: { kind: "conflict", message: NOT_KEPT_MESSAGE } });
          }
          return;
        }
        // 退避した版を上書きできるのは、選択時の競合に対する今回の保存だけ。
        self.syncPendingEdit(false);
        if (self.store.get().session !== backup.session) return;
        // 基準版は A のまま。解消中の外部の版 B は self.flow が持つ（incoming を消したあとに届く B の通知を、
        // A と比べて新しい変更と誤り、保存の結果を競合で覆わないようにする）。
        self.store.set((prev) => ({
          ...prev,
          incoming: null,
          session: { ...backup.session, saveState: "dirty", problem: null },
        }));
      }
      await performSave(backup);
    };
    saveChain = saveChain.then(run, run);
    return saveChain as Promise<void>;
  }

  /** この操作の文書がまだ開いているか。応答を受け取ったら、状態を変える前に必ず確かめる。 */
  function sessionFor(key: FlowKey): DocumentSession | null {
    const { loadId, session } = self.store.get();
    if (self.flow.phase === "idle" || self.flow.write.op !== key.op) return null;
    return loadId === key.loadId && session?.path === key.path ? session : null;
  }

  async function performSave(resolution?: ConflictResolution): Promise<ConflictOutcome> {
    cancelAutosave();
    const { session, loadId } = self.store.get();
    if (!session) return "unresolved";
    if (session.saveState !== "dirty" && session.saveState !== "save_error") return "unresolved";

    // 保存する内容を先に固定する。保存中の入力は次の dirty として扱う。
    // 比べる画面で組み立てた本文は、決着してから session.text に入れる（ADR-038 §3）。
    const content = resolution?.content ?? session.text;
    const key: FlowKey = { path: session.path, loadId, op: ++ops };
    const write: PendingWrite = {
      ...key,
      content,
      shown: session.text,
      composed: resolution?.content != null,
      resolves: resolution?.revision ?? null,
    };
    self.flow = beginWrite(write);
    patchSession({ saveState: "saving", problem: null });
    try {
      return await runPrepareToSettle(key, write, session, resolution);
    } finally {
      self.flow = finishWrite(self.flow, key);
      // どの決着を通っても、画面に出なかった本文はここで控えに残す。
      if (self.unseen) await queueRecovery(() => self.keepUnseen());
    }
  }

  /**
   * `preparing → writing → verifying → settled`（失敗時は `failed`）を実行する。
   * `performSave` と `keepMine`（`checking` / `backing_up` から同一 `saveChain` 内で移行）の双方から使う。
   */
  async function runPrepareToSettle(
    key: FlowKey,
    write: PendingWrite,
    session: DocumentSession,
    resolution?: ConflictResolution,
  ): Promise<ConflictOutcome> {
    const startedDeleteEpoch = deleteEpoch;
    try {
      const prep = await prepareSnapshot(key, write, session, startedDeleteEpoch, resolution);
      if (prep !== "send") return prep;
      self.flow = sendWrite(self.flow, key);
      if (self.flow.phase !== "writing") {
        // 状態機械の送信前不変条件により送信不可（mismatch / removed）
        self.flow = beginRecheck(self.flow, key);
        return await converge(
          key,
          deleteEpoch !== startedDeleteEpoch || sessionFor(key)?.saveState === "missing",
          write.resolves != null,
          write.resolves,
        );
      }
      const written = await native.saveDocument({
        path: session.path,
        content: write.content,
        lineEnding: session.lineEnding,
        hasBom: session.hasBom,
        // 退避できた外部版は保存時の照合だけに使い、原稿の基準版にはしない。
        expectedRevision: resolution?.revision ?? session.revision,
        ...(resolution?.keepExternal ? { keepExternal: true } : {}),
      });
      self.flow = answerWrite(self.flow, key, written);
      if (resolution?.content != null) self.unseen = { path: key.path, content: write.content, base: session.revision };
      return await publishWritten(key, written, await checkDisk(key, written), resolution?.show);
    } catch (raw) {
      return await publishFailure(
        key,
        raw instanceof NativeError ? raw : new NativeError("IO_ERROR"),
        resolution,
      );
    }
  }

  /**
   * 書く前の控え。原本の置換後に停止したり削除に失敗したりしても、旧版を復元候補にしない。
   * 先行する定期書込を待ち、既存の snapshot だけを今の画面の原稿（追記が無ければ保存予定の本文）に更新する。
   * 競合解消（`resolves != null`）は `sendWrite` 直前まで `syncPendingEdit` と 4 段階優先順（ADR-041 §2.4）を検査する。
   */
  async function prepareSnapshot(
    key: FlowKey,
    write: PendingWrite,
    session: DocumentSession,
    startedDeleteEpoch: number,
    resolution?: ConflictResolution,
  ): Promise<"send" | ConflictOutcome> {
    await queueRecovery(async () => {
      if (!self.snapshotMayExist) return;
      const previous = await native.readRecoverySnapshot(session.path);
      self.snapshotMayExist = previous != null;
      const { text } = sessionFor(key) ?? session;
      if (previous && previous.content !== text) {
        await writeSnapshot(session.path, text, session.revision);
      }
    }).catch(() => {
      self.snapshotMayExist = true;
      recoveryWarning?.(RECOVERY_WARNING);
    });
    if (write.resolves != null) self.syncPendingEdit(false);
    const ready = sessionFor(key);
    if (!ready) {
      await queueRecovery(() => self.writeLatest(key.path));
      return "unresolved";
    }
    const notice: NoticeWindow = self.flow.phase === "preparing" ? self.flow.notice : NO_NOTICE;
    const mismatch = self.flow.phase === "preparing" ? self.flow.mismatch : null;

    // 第 1 優先: 原本の外部削除（ADR-041 §2.4・行 #42）
    const deleted = await onDeletePriority(key, startedDeleteEpoch, notice, ready, write.resolves != null, write.resolves);
    if (deleted !== "none") return deleted;

    // 第 2 優先: 競合・観測済み mismatch（preparing 中の B' → 遅延 B を含む。行 #42）
    if (
      ready.saveState === "conflict" ||
      mismatch !== null ||
      (write.resolves != null && diffWin(notice, write.resolves))
    ) {
      if (write.resolves != null) {
        self.flow = beginRecheck(self.flow, key);
        return await converge(key, false, true, write.resolves);
      }
      await queueRecovery(() => self.writeLatest(key.path));
      return "unresolved";
    }

    // 第 4 優先: 競合解消の送信前追記のみ（aborted_by_edit。行 #43）
    if (write.resolves != null && ready.text !== write.shown) {
      await setConflict(
        key.path,
        ready,
        write.resolves,
        resolution?.session.problem?.message ?? EXTERNAL_CHANGED_MESSAGE,
        resolution?.session.problem?.notKept,
      );
      return "unresolved";
    }

    return "send";
  }

  /**
   * 書けたあと、応答までに届いた通知があれば `deleteEpoch` と `NoticeWindow` を使ってディスクに聞く（行 #49）。
   * 削除観測時は過去通知へフォールバックせず、削除後の新規照会で実ディスク再作成を確認したときだけ競合へ移す。
   */
  async function checkDisk(key: FlowKey, written: DiskRevision): Promise<DiskCheck> {
    let deleteSeen = sessionFor(key)?.saveState === "missing";
    for (let attempt = 0; attempt < MAX_RECHECK; attempt += 1) {
      const current = sessionFor(key);
      if (!current) return { kind: "same" };
      if (current.saveState === "missing") deleteSeen = true;
      const taken = takeNotice(self.flow, key);
      self.flow = taken.flow;
      const win = taken.notice;
      if (win.kind === "none") return deleteSeen ? { kind: "missing" } : { kind: "same" };
      if (win.kind === "removed") return { kind: "missing" };
      const postDelete = deleteSeen || win.kind === "removed_then_changed";
      if (postDelete) deleteSeen = true;
      const dEpoch = deleteEpoch;
      const read = await readDiskRev(key.path);
      const after = sessionFor(key);
      if (!after) return { kind: "same" };
      const during = self.flow.phase === "verifying" ? self.flow.notice : NO_NOTICE;
      if (read.kind === "not_found") {
        deleteEpoch += 1;
        conflictEpoch += 1;
        recreateCandidate = null;
        deleteSeen = true;
        if (hasChangeWin(during)) continue;
        return { kind: "missing" };
      }
      if (read.kind === "error") {
        if (deleteSeen || deleteEpoch !== dEpoch || after.saveState === "missing") return { kind: "missing" };
        return { kind: "unknown", revision: win.kind === "single" ? win.revision : win.latest };
      }
      if (deleteEpoch !== dEpoch) {
        deleteSeen = true;
        if (hasChangeWin(during)) continue;
        return { kind: "missing" };
      }
      if (during.kind === "removed") return { kind: "missing" };
      if (during.kind !== "none") {
        if (during.kind === "single" && sameRevision(during.revision, read.revision)) {
          self.flow = takeNotice(self.flow, key).flow;
        } else {
          continue;
        }
      }
      if (postDelete) return { kind: "recreated", revision: read.revision };
      if (!sameRevision(read.revision, written)) return { kind: "changed", revision: read.revision };
      return { kind: "same" };
    }
    return deleteSeen || sessionFor(key)?.saveState === "missing"
      ? { kind: "missing" }
      : { kind: "unknown", revision: null };
  }

  /**
   * 書けた本文の決着を、画面・控えへ移す。session の公開・Editor への反映・self.flow の決着は同じ同期区間で行う。
   * あいだに await を入れない（入れると、決める前の本文への追記が結果を上書きする）。
   */
  async function publishWritten(
    key: FlowKey,
    written: DiskRevision,
    check: DiskCheck,
    show?: ShowDecided,
  ): Promise<ConflictOutcome> {
    // 未同期の入力は、組み立てた本文を画面に出す前に取り込む（あとから古い Editor の本文で覆わない）。
    if (self.flow.phase === "verifying" && self.flow.write.composed) self.syncPendingEdit(false);
    const current = sessionFor(key);
    if (!current || self.flow.phase !== "verifying") return "unresolved";
    const { write } = self.flow;
    const result = settleWrite(write, written, current, check);
    const reveal = () => {
      if (!write.composed) return;
      self.store.set((prev) => ({ ...prev, deciding: false }));
      if (result.text !== write.content) return;
      self.unseen = null;
      try {
        show?.(write.content);
      } catch {
        // Editor に入れられなかった。決める前の本文を残さず、結果の本文で作り直す。
        self.store.set((prev) => ({ ...prev, loadId: ++loads }));
      }
    };
    self.flow = settled(self.flow, key);

    if (result.kind === "saved") {
      const hasPending = hasPendingEditFor(current.path);
      // 未同期分（pendingEdit）を除く session.text が保存完了していれば、
      // 変換が取り消されて元の session.text へ戻ったときに clean へ戻せるよう更新する。
      if (!result.edited && hasPending && pendingEdit) pendingEdit.wasClean = true;
      stale = null;
      conflictEpoch += 1;
      patchSession({
        text: result.text,
        revision: written,
        saveState: result.edited || hasPending ? "dirty" : "clean",
        problem: null,
      });
      reveal();
      if (result.edited) scheduleAutosave();
      // 控えを消すのは、確かめたうえで clean のときだけ。
      else if (!hasPending) await clearSaved(key.path);
      return "resolved";
    }

    // 保存済みにしない。原本は作り直さず・黙って読み直さず（読み直すと書いたばかりの本文が画面からもディスクからも
    // 消える）、Editor・本文・控えを同じ本文にそろえる。
    cancelAutosave();
    conflictEpoch += 1;
    if (result.kind === "missing") {
      self.store.set((prev) => ({
        ...prev,
        incoming: null,
        session: prev.session
          ? {
              ...current,
              text: result.text,
              saveState: "missing",
              problem: { kind: "missing", message: EXTERNAL_DELETED_MESSAGE },
            }
          : null,
      }));
      reveal();
      await queueRecovery(() => self.writeLatest(key.path));
      return "unresolved";
    }
    const message = {
      shown: CONFLICT_CHANGED_MESSAGE,
      changed: WRITTEN_BACK_MESSAGE,
      unknown: UNVERIFIED_MESSAGE,
      edited: EDITED_WHILE_DECIDING_MESSAGE,
    }[result.why];
    self.store.set((prev) => ({
      ...prev,
      incoming: result.incoming ? { revision: result.incoming } : null,
      session: {
        ...current,
        text: result.text,
        saveState: "conflict",
        problem: result.why === "shown" && current.problem ? current.problem : { kind: "conflict", message },
      },
    }));
    reveal();
    await queueRecovery(() => self.writeLatest(key.path));
    return result.why === "changed" || result.why === "shown" || result.why === "unknown"
      ? "changed"
      : "unresolved";
  }

  /** 書けなかった（または書けたか分からない）。統一 deleteEpoch・削除優先・NoticeWindow で収束させる（行 #45〜#48）。 */
  async function publishFailure(
    key: FlowKey,
    error: NativeError,
    resolution?: ConflictResolution,
  ): Promise<ConflictOutcome> {
    const notKept = externalNotKept(error.code);
    self.flow = failWrite(self.flow, key);
    self.syncPendingEdit(false);
    const current = sessionFor(key);
    if (!current) return "unresolved";
    const win = takeNotice(self.flow, key);
    self.flow = win.flow;
    const w = win.notice;
    const isRes = resolution != null;
    const target = resolution?.revision ?? null;

    const alreadyMissing = current.saveState === "missing";
    if (alreadyMissing || isRemovedWin(w)) {
      if (w.kind === "removed_then_changed" || (alreadyMissing && hasChangeWin(w))) {
        return await converge(key, true, isRes, target, undefined, notKept, error.message);
      }
      await applyMissing(key, false);
      return "unresolved";
    }

    if (notKept && w.kind === "none") {
      await setConflict(key.path, current, target, error.message, notKept);
      return "unresolved";
    }

    if (notKept || error.code === "CONFLICT" || error.code === "NOT_FOUND" || isRes || w.kind !== "none") {
      const msg =
        error.code === "CONFLICT"
          ? isRes
            ? CONFLICT_CHANGED_MESSAGE
            : staleFor(current)
              ? STALE_CONFLICT_MESSAGE
              : error.message
          : undefined;
      return await converge(
        key,
        false,
        isRes,
        target,
        msg,
        notKept,
        error.code === "CONFLICT" ? undefined : error.message,
        !isRes && error.code !== "CONFLICT" && !notKept ? current.revision : undefined,
      );
    }

    await setSaveError(key.path, current, error.message);
    return "unresolved";
  }

  function patchMissing(path: string, loadId: number, bumpDelete: boolean): boolean {
    const state = self.store.get();
    if (state.session?.path !== path || state.loadId !== loadId) return false;
    if (bumpDelete) {
      deleteEpoch += 1;
      recreateCandidate = null;
    }
    conflictEpoch += 1;
    self.syncPendingEdit(false);
    cancelAutosave();
    self.store.set((prev) =>
      prev.session && prev.session.path === path && prev.loadId === loadId
        ? {
            ...prev,
            incoming: null,
            session: {
              ...prev.session,
              saveState: "missing",
              problem: { kind: "missing", message: EXTERNAL_DELETED_MESSAGE },
            },
          }
        : prev,
    );
    return true;
  }

  async function applyMissing(key: FlowKey, bumpDelete: boolean): Promise<void> {
    if (!sessionFor(key)) return;
    patchMissing(key.path, key.loadId, bumpDelete);
    await queueRecovery(() => self.writeLatest(key.path));
  }

  async function setConflict(
    path: string,
    current: DocumentSession,
    revision: DiskRevision | null,
    message: string,
    notKept?: DocumentProblem["notKept"],
  ): Promise<void> {
    conflictEpoch += 1;
    cancelAutosave();
    const problem: DocumentProblem = notKept ? { kind: "conflict", message, notKept } : { kind: "conflict", message };
    self.store.set((prev) => ({
      ...prev,
      incoming: revision ? { revision } : null,
      session: { ...current, saveState: "conflict", problem },
    }));
    await queueRecovery(() => self.writeLatest(path));
  }

  async function setSaveError(path: string, current: DocumentSession, message: string): Promise<void> {
    conflictEpoch += 1;
    cancelAutosave();
    self.store.set((prev) => ({
      ...prev,
      incoming: null,
      session: { ...current, saveState: "save_error", problem: { kind: "save_error", message } },
    }));
    await queueRecovery(() => self.writeLatest(path));
  }

  async function onDeletePriority(
    key: FlowKey,
    dEpoch: number,
    win: NoticeWindow,
    current: DocumentSession,
    isRes: boolean,
    target: DiskRevision | null,
    message?: string,
  ): Promise<"none" | ConflictOutcome> {
    if (deleteEpoch === dEpoch && current.saveState !== "missing" && !isRemovedWin(win)) return "none";
    if (win.kind === "removed_then_changed" || (deleteEpoch !== dEpoch && hasChangeWin(win))) {
      self.flow = beginRecheck(self.flow, key);
      return await converge(key, true, isRes, target, message);
    }
    await applyMissing(key, false);
    return "unresolved";
  }

  /**
   * `rechecking` / `failed` 共通の収束再照会（ADR-041 §2.3・行 #33〜#38・#45〜#48）。
   * 削除優先・`deleteEpoch` 一律失効・`NOT_FOUND` 非フォールバック・`NoticeWindow` 収束を 1 か所で守る。
   */
  async function converge(
    key: FlowKey,
    deleteObserved: boolean,
    isRes: boolean,
    target: DiskRevision | null,
    message?: string,
    notKept?: DocumentProblem["notKept"],
    errorMessage?: string,
    saveErrorBase?: DiskRevision | null,
  ): Promise<ConflictOutcome> {
    let deleteSeen = deleteObserved || sessionFor(key)?.saveState === "missing";
    const entry = takeNotice(self.flow, key);
    self.flow = entry.flow;
    if (entry.notice.kind === "removed" || (deleteSeen && entry.notice.kind === "none" && !deleteObserved)) {
      await applyMissing(key, false);
      return "unresolved";
    }
    if (entry.notice.kind === "removed_then_changed") {
      deleteSeen = true;
      patchMissing(key.path, key.loadId, false);
    }

    for (let attempt = 0; attempt < MAX_RECHECK; attempt += 1) {
      if (!sessionFor(key)) return "unresolved";
      const dEpoch = deleteEpoch;
      const read = await readDiskRev(key.path);
      self.syncPendingEdit(false);
      const current = sessionFor(key);
      if (!current) return "unresolved";
      const taken = takeNotice(self.flow, key);
      self.flow = taken.flow;
      const w = taken.notice;

      if (read.kind === "not_found") {
        patchMissing(key.path, key.loadId, true);
        deleteSeen = true;
        if (hasChangeWin(w)) continue;
        await queueRecovery(() => self.writeLatest(key.path));
        return "unresolved";
      }

      if (read.kind === "error") {
        if (deleteSeen || deleteEpoch !== dEpoch || current.saveState === "missing" || isRemovedWin(w)) {
          await applyMissing(key, false);
          return "unresolved";
        }
        if (saveErrorBase !== undefined && errorMessage) {
          await setSaveError(key.path, current, errorMessage);
          return "unresolved";
        }
        await setConflict(key.path, current, null, errorMessage ?? message ?? CONFLICT_CHANGED_MESSAGE);
        return errorMessage ? "unresolved" : "changed";
      }

      const now = read.revision;
      if (deleteEpoch !== dEpoch || isRemovedWin(w)) {
        deleteSeen = true;
        if (hasChangeWin(w)) {
          patchMissing(key.path, key.loadId, false);
          continue;
        }
        await applyMissing(key, false);
        return "unresolved";
      }
      if (!convergedWin(w, now)) continue;

      recreateCandidate = null;
      if (saveErrorBase != null && sameRevision(now, saveErrorBase) && errorMessage) {
        await setSaveError(key.path, current, errorMessage);
        return "unresolved";
      }
      const sameTarget = target != null && sameRevision(now, target);
      if (
        !isRes &&
        !notKept &&
        current.saveState === "conflict" &&
        sameOptionalRevision(self.store.get().incoming?.revision ?? null, now)
      ) {
        await queueRecovery(() => self.writeLatest(key.path));
        return "changed";
      }
      const msg =
        (notKept || errorMessage) && sameTarget
          ? errorMessage!
          : (message ?? (isRes || !staleFor(current) ? CONFLICT_CHANGED_MESSAGE : STALE_CONFLICT_MESSAGE));
      await setConflict(key.path, current, now, msg, notKept && sameTarget ? notKept : undefined);
      return sameTarget && (notKept != null || errorMessage != null) ? "unresolved" : "changed";
    }

    self.syncPendingEdit(false);
    const current = sessionFor(key);
    if (!current) return "unresolved";
    if (deleteSeen || current.saveState === "missing") {
      await applyMissing(key, false);
      return "unresolved";
    }
    await setConflict(key.path, current, null, message ?? CONFLICT_CHANGED_MESSAGE);
    return "changed";
  }

  function patchSession(patch: Partial<DocumentSession>): void {
    self.store.set((prev) =>
      prev.session ? { ...prev, session: { ...prev.session, ...patch } } : prev,
    );
  }

  /**
   * `idle (missing)` / `settled (missing)` の再作成候補（遅延 C / Created）を最新 `deleteEpoch` で照会する（行 #12・#50）。
   * 先行照会①の `NOT_FOUND` で世代が進んでも、応答前に届いた有効な後続候補②を保持して新世代で再照会し、
   * 途中に実削除が割り込めば候補を破棄して欠落を維持する（settled → idle をまたぐ場合も含む）。
   */
  async function probeMissing(path: string, loadId: number, triggerSeq: number): Promise<void> {
    for (let attempt = 0; attempt < MAX_RECHECK; attempt += 1) {
      const cur0 = self.store.get();
      if (cur0.session?.path !== path || cur0.loadId !== loadId || cur0.session.saveState !== "missing") return;
      if (isNoting(self.flow)) return;
      const startedDeleteEpoch = deleteEpoch;
      const startedConflictEpoch = conflictEpoch;
      const read = await readDiskRev(path);
      const cur = self.store.get();
      if (cur.session?.path !== path || cur.loadId !== loadId) return;
      if (isNoting(self.flow)) return;

      if (read.kind === "not_found") {
        if (cur.session.saveState !== "missing" || conflictEpoch !== startedConflictEpoch) return;
        deleteEpoch += 1;
        conflictEpoch += 1;
        self.syncPendingEdit(false);
        const cand = recreateCandidate;
        if (cand && cand.path === path && cand.loadId === loadId && cand.seq > triggerSeq) {
          if (cand.retryEpoch === deleteEpoch) return;
          cand.retryEpoch = deleteEpoch;
          triggerSeq = cand.seq;
          continue;
        }
        if (cand && cand.path === path && cand.loadId === loadId && cand.seq <= triggerSeq) {
          recreateCandidate = null;
        }
        return;
      }

      if (read.kind === "error") return;

      if (deleteEpoch !== startedDeleteEpoch) {
        const cand = recreateCandidate;
        if (
          cand &&
          cand.path === path &&
          cand.loadId === loadId &&
          cand.seq >= triggerSeq &&
          cand.retryEpoch !== deleteEpoch
        ) {
          cand.retryEpoch = deleteEpoch;
          triggerSeq = cand.seq;
          continue;
        }
        return;
      }

      if (cur.session.saveState !== "missing" || conflictEpoch !== startedConflictEpoch) return;
      const cand = recreateCandidate;
      if (cand && cand.path === path && cand.loadId === loadId && cand.seq > triggerSeq) {
        triggerSeq = cand.seq;
        continue;
      }

      recreateCandidate = null;
      self.syncPendingEdit(false);
      const latest = self.store.get();
      if (
        latest.session?.path !== path ||
        latest.loadId !== loadId ||
        latest.session.saveState !== "missing" ||
        deleteEpoch !== startedDeleteEpoch
      ) {
        return;
      }
      conflictEpoch += 1;
      cancelAutosave();
      self.store.set((prev) => ({
        ...prev,
        incoming: { revision: read.revision },
        session: prev.session
          ? {
              ...prev.session,
              saveState: "conflict",
              problem: { kind: "conflict", message: EXTERNAL_CHANGED_MESSAGE },
            }
          : null,
      }));
      return;
    }
  }

  /** 新しい外部変更。clean なら読み直し、未保存の本文があれば競合にする。 */
  async function applyExternalChange(path: string, revision: DiskRevision): Promise<void> {
    const session = self.store.get().session;
    if (session?.path !== path) return;
    if (session.saveState === "clean" && !hasPendingEditFor(session.path)) {
      let reload = self.reloadFromDisk();
      externalReload = reload;
      await reload;
      // 読込中に次の通知が読み直しを始めたら、こちらの結果は使われない。次の結果（失敗も）を自分の結果にする。
      // 成功として返すと、次の読み直しの失敗で App が出した「古い内容の可能性」の警告を消してしまう。
      while (reload !== externalReload) {
        reload = externalReload;
        await reload;
      }
      // 読込中に編集された場合だけ競合へ。別ファイルや新しい版には触れない。
      const after = self.store.get().session;
      if (
        after?.path !== path ||
        after.revision !== session.revision ||
        (after.saveState !== "dirty" && !hasPendingEditFor(path))
      )
        return;
    }

    // 競合時に未同期の変換中・確定直後テキストを取り込み、退避や上書き保存で失われないようにする。
    self.syncPendingEdit(false);
    cancelAutosave();
    conflictEpoch += 1;
    self.store.set((prev) => ({
      ...prev,
      incoming: { revision },
      session: prev.session
        ? {
            ...prev.session,
            saveState: "conflict",
            problem: {
              kind: "conflict",
              message: EXTERNAL_CHANGED_MESSAGE,
            },
          }
        : null,
    }));
  }

  /** まだ公開していない文書への通知を、開いている途中の open() に覚える。 */
  function noteOpening(path: string, missed: DiskRevision | "removed"): void {
    for (const pending of opening) if (pending.path === path) pending.missed = missed;
  }

  function matchesAccepted(a: KeepMineAcceptance): boolean {
    const st = self.store.get();
    return (
      st.loadId === a.loadId &&
      st.session === a.session &&
      st.session.path === a.path &&
      st.session.saveState === "conflict" &&
      conflictEpoch === a.conflictEpoch &&
      deleteEpoch === a.deleteEpoch &&
      sameOptionalRevision(st.incoming?.revision ?? null, a.target)
    );
  }

  function expiredOutcome(a: KeepMineAcceptance): ConflictOutcome {
    const st = self.store.get();
    if (
      st.session?.path === a.path &&
      st.loadId === a.loadId &&
      st.session.saveState === "conflict" &&
      (a.target == null || !sameOptionalRevision(st.incoming?.revision ?? null, a.target))
    ) {
      return "changed";
    }
    return "unresolved";
  }

  async function runKeepMine(accepted: KeepMineAcceptance): Promise<ConflictOutcome> {
    if (renaming) await renaming.catch(() => {});
    self.syncPendingEdit(false);
    if (!matchesAccepted(accepted)) return expiredOutcome(accepted);

    // 行 #3: 前回未表示本文（self.unseen）は未決着に入る前の idle で必須退避する（I7・ロック順 saveChain → queueRecovery）。
    if (self.unseen && !(await queueRecovery(() => self.keepUnseen()))) {
      const cur = self.store.get().session;
      if (cur === accepted.session && cur.saveState === "conflict") {
        patchSession({ problem: { kind: "conflict", message: NOT_KEPT_MESSAGE } });
      }
      return "unresolved";
    }
    self.syncPendingEdit(false);
    if (!matchesAccepted(accepted)) return expiredOutcome(accepted);

    const key: FlowKey = { path: accepted.path, loadId: accepted.loadId, op: ++ops };
    const write: PendingWrite = {
      ...key,
      content: accepted.session.text,
      shown: accepted.session.text,
      composed: false,
      resolves: accepted.target,
    };
    self.flow = beginCheck(write);
    try {
      // 行 #2 (target = null) および 行 #13〜#20 (checking) の事前照合。
      const checked = await verifyTarget(key, write, accepted.target, "checking");
      if (checked !== "proceed") return checked;
      const target = accepted.target!;

      // backing_up（行 #23〜#29）: 古い控え時のみ外部版 B を recovery/discarded/ へ退避する。
      const beforeBackup = sessionFor(key);
      if (!beforeBackup) return "unresolved";
      if (staleFor(beforeBackup)) {
        const backed = await runBackupStep(key, write, target);
        if (backed !== "proceed") return backed;
      }

      // preparing → writing → verifying → settled（行 #42〜#50）を同一 saveChain 内で実行する。
      self.syncPendingEdit(false);
      const current = sessionFor(key);
      if (!current) return "unresolved";
      self.flow = beginPrepare(self.flow, key);
      conflictEpoch += 1;
      self.store.set((prev) => ({
        ...prev,
        incoming: null,
        session: { ...current, saveState: "saving", problem: null },
      }));
      return await runPrepareToSettle(key, write, current, {
        session: accepted.session,
        revision: target,
        keepExternal: true,
      });
    } finally {
      self.flow = finishWrite(self.flow, key);
      if (self.unseen) await queueRecovery(() => self.keepUnseen());
    }
  }

  /**
   * `checking`（行 #2・#13〜#20）および `backing_up` の純粋な `B` 重複通知時の有界再照合（行 #24）。
   * 4 段階優先順（削除 > 不一致/再競合 > 読取失敗 > 送信前追記のみ）に従う。
   */
  async function verifyTarget(
    key: FlowKey,
    write: PendingWrite,
    target: DiskRevision | null,
    phase: "checking" | "backing_up",
  ): Promise<"proceed" | ConflictOutcome> {
    const confirmMsg = target ? undefined : CONFIRMED_DISK_MESSAGE;
    for (let attempt = 0; attempt < MAX_RECHECK; attempt += 1) {
      const startedDeleteEpoch = deleteEpoch;
      self.flow = takeNotice(self.flow, key).flow;
      const read = await readDiskRev(key.path);
      self.syncPendingEdit(false);
      const current = sessionFor(key);
      if (!current) return "unresolved";
      const taken = takeNotice(self.flow, key);
      self.flow = taken.flow;
      const w = taken.notice;
      const mismatch = self.flow.phase === phase ? self.flow.mismatch : null;

      if (read.kind === "not_found") {
        patchMissing(key.path, key.loadId, true);
        if (hasChangeWin(w)) {
          self.flow = beginRecheck(self.flow, key);
          return await converge(key, true, true, target, confirmMsg);
        }
        await queueRecovery(() => self.writeLatest(key.path));
        return "unresolved";
      }
      const deleted = await onDeletePriority(key, startedDeleteEpoch, w, current, true, target, confirmMsg);
      if (deleted !== "none") return deleted;

      if (!target) {
        if (read.kind === "error") {
          patchSession({ problem: { kind: "conflict", message: CONFIRM_FAILED_MESSAGE } });
          await queueRecovery(() => self.writeLatest(key.path));
          return "unresolved";
        }
        if (!convergedWin(w, read.revision)) {
          self.flow = beginRecheck(self.flow, key);
          return await converge(key, false, true, null, CONFIRMED_DISK_MESSAGE);
        }
        await setConflict(key.path, current, read.revision, CONFIRMED_DISK_MESSAGE);
        return "changed";
      }

      const readDiff = read.kind === "ok" && !sameRevision(read.revision, target);
      if (mismatch !== null || readDiff || diffWin(w, target)) {
        if (readDiff && convergedWin(w, read.revision)) {
          await setConflict(key.path, current, read.revision, CONFLICT_CHANGED_MESSAGE);
          return "changed";
        }
        self.flow = beginRecheck(self.flow, key);
        return await converge(key, false, true, target);
      }

      if (read.kind === "error") {
        if (phase === "backing_up") {
          await setConflict(key.path, current, null, CONFLICT_CHANGED_MESSAGE);
          return "changed";
        }
        patchSession({ problem: { kind: "conflict", message: CONFIRM_FAILED_MESSAGE } });
        await queueRecovery(() => self.writeLatest(key.path));
        return "unresolved";
      }

      if (current.text !== write.shown) {
        await queueRecovery(() => self.writeLatest(key.path));
        return "unresolved";
      }

      if (w.kind === "none") return "proceed";
    }

    self.syncPendingEdit(false);
    const current = sessionFor(key);
    if (!current) return "unresolved";
    await setConflict(key.path, current, null, CONFLICT_CHANGED_MESSAGE);
    return "changed";
  }

  /** `backing_up`（行 #23〜#29）。外部版 B を `recovery/discarded/` へ退避し、4 段階優先順で次遷移を決める。 */
  async function runBackupStep(
    key: FlowKey,
    write: PendingWrite,
    target: DiskRevision,
  ): Promise<"proceed" | ConflictOutcome> {
    self.flow = beginBackup(self.flow, key);
    const startedDeleteEpoch = deleteEpoch;
    const backup = await queueRecovery(() => native.backupExternalRevision(key.path, target)).then(
      () => ({ ok: true as const }),
      (raw) => ({
        ok: false as const,
        error: raw instanceof NativeError ? raw : new NativeError("IO_ERROR"),
      }),
    );
    self.syncPendingEdit(false);
    const current = sessionFor(key);
    if (!current) return "unresolved";
    const taken = takeNotice(self.flow, key);
    self.flow = taken.flow;
    const w = taken.notice;
    const mismatch = self.flow.phase === "backing_up" ? self.flow.mismatch : null;

    const deleted = await onDeletePriority(key, startedDeleteEpoch, w, current, true, target);
    if (deleted !== "none") return deleted;

    if (!backup.ok && backup.error.code === "NOT_FOUND") {
      self.flow = beginRecheck(self.flow, key);
      return await converge(key, false, true, target, undefined, undefined, NOT_KEPT_MESSAGE);
    }

    if ((!backup.ok && backup.error.code === "CONFLICT") || mismatch !== null || diffWin(w, target)) {
      self.flow = beginRecheck(self.flow, key);
      return await converge(key, false, true, target);
    }

    if (!backup.ok) {
      patchSession({ problem: { kind: "conflict", message: NOT_KEPT_MESSAGE } });
      await queueRecovery(() => self.writeLatest(key.path));
      return "unresolved";
    }

    if (current.text !== write.shown) {
      await queueRecovery(() => self.writeLatest(key.path));
      return "unresolved";
    }

    if (w.kind === "none") return "proceed";
    return await verifyTarget(key, write, target, "backing_up");
  }

  /** B 以降に外で変わった。書かずに競合のまま、選び直させる（ADR-038 §3・AC-T-8）。 */
  function markChanged(
    session: DocumentSession,
    revision: DiskRevision | null,
    message = CONFLICT_CHANGED_MESSAGE,
  ): void {
    conflictEpoch += 1;
    self.store.set((prev) =>
      prev.session === session
        ? {
            ...prev,
            incoming: revision ? { revision } : prev.incoming,
            session: { ...session, problem: { kind: "conflict", message } },
          }
        : prev,
    );
  }

  async function readCompare(path: string, seq: number, notice?: string): Promise<ConflictCompare | null> {
    const started = self.store.get();
    if (started.session?.path !== path || started.session.saveState !== "conflict") return null;
    const startedLoadId = started.loadId;
    const startedDeleteEpoch = deleteEpoch;
    const keep = () => queueRecovery(() => self.writeLatest(path));
    await keep();
    if (self.store.get().compare?.seq !== seq) return null;
    if (deleteEpoch !== startedDeleteEpoch || self.store.get().loadId !== startedLoadId) return null;
    const readConflictEpoch = conflictEpoch;
    let doc: { content: string; revision: DiskRevision };
    try {
      doc = await native.readDocument(path);
    } catch (raw) {
      const error = raw instanceof NativeError ? raw : new NativeError("IO_ERROR");
      if (error.code === "NOT_FOUND") {
        // 保持済みの過去通知（incoming = B 等）へフォールバックせず missing を確定し比べる画面を閉じる（行 #5）。
        if (patchMissing(path, startedLoadId, true)) {
          await queueRecovery(() => self.writeLatest(path));
        }
        return null;
      }
      throw error;
    }
    const { content: theirs, revision } = doc;
    for (let kept: string | undefined, first = true; ; first = false) {
      if (self.store.get().compare?.seq !== seq) return null;
      self.syncPendingEdit(false);
      const { session, incoming, loadId } = self.store.get();
      if (
        loadId !== startedLoadId ||
        deleteEpoch !== startedDeleteEpoch ||
        session?.path !== path ||
        session.saveState !== "conflict"
      ) {
        return null;
      }
      // 通知より先にディスクが進んでいたら（同一内容・更新時刻違い B' を含む）、見せる版を B として整合させる。
      // 読んだ直後かつ読込中に新しい通知が届いていないときだけ（より新しい通知は巻き戻さない。ADR-041 §2.1）。
      if (
        first &&
        conflictEpoch === readConflictEpoch &&
        (!incoming || !sameRevision(incoming.revision, revision))
      ) {
        conflictEpoch += 1;
        self.store.set((prev) => ({ ...prev, incoming: { revision } }));
      }
      // 読む前に書いた本文とは比べない。待つあいだの定期書込が控えを替えたあと、原稿だけ元に戻っていることがある
      // （Editor を通らない編集。PR #117 の 182ac13 への独立レビュー P1）。読んだあとに書いた本文とだけ比べる。
      if (session.text === kept) {
        if (deleteEpoch !== startedDeleteEpoch || self.store.get().loadId !== startedLoadId) return null;
        const versions = { path, mine: kept, theirs, revision };
        // 一致を確かめたのと同じ同期区間で見せる。
        self.store.set((prev) => ({ ...prev, compare: { seq, view: { seq, versions, notice } } }));
        return versions;
      }
      kept = await keep();
    }
  }

  /** 同じ文書が競合のままで、外部の版が B から替わった（通知が届いた）か。 */
  function movedFrom(path: string, b: DiskRevision): boolean {
    const { session, incoming } = self.store.get();
    return session?.path === path && session.saveState === "conflict" && incoming?.revision.contentHash !== b.contentHash;
  }

  /** 今の session で選び直させる（markChanged の、参照が替わったあと版）。 */
  function markChangedLatest(revision: DiskRevision | null): void {
    const latest = self.store.get().session;
    if (latest?.saveState === "conflict") markChanged(latest, revision);
  }

  async function runDecision(
    b: DiskRevision,
    decision: "mine" | "theirs" | { content: string },
    show?: ShowDecided,
  ): Promise<ConflictOutcome> {
    self.syncPendingEdit(false);
    const session = self.store.get().session;
    if (session?.saveState !== "conflict") return "unresolved";
    const path = session.path;
    if (self.store.get().incoming?.revision.contentHash !== b.contentHash) {
      markChanged(session, null);
      return "changed";
    }
    if (decision === "mine") {
      return await self.keepMine(b);
    } else if (decision === "theirs") {
      await self.reloadFromDisk(b);
    } else {
      self.store.set((prev) => ({ ...prev, deciding: true }));
      const didSetAside = await setAside(session, () => true, true).catch(() => false);
      // 退避の間に C の通知が届くと session の参照が替わる。失敗ではなく、選び直させる（PR #117 レビュー P1）。
      if (movedFrom(path, b)) {
        markChangedLatest(null);
        return "changed";
      }
      if (!didSetAside) {
        if (self.store.get().session === session) {
          patchSession({
            problem: { kind: "conflict", message: "自分の本文を退避できないため、決めませんでした。" },
          });
        }
        return "unresolved";
      }
      // 退避の書き込み中にディスクが変わっていないか、書く直前に確かめる。
      const now = await native.documentRevision(path).catch(() => null);
      if (movedFrom(path, b)) {
        markChangedLatest(null);
        return "changed";
      }
      if (self.store.get().session !== session) return "unresolved";
      if (!now || now.contentHash !== b.contentHash || self.store.get().incoming?.revision.contentHash !== b.contentHash) {
        if (now) markChanged(session, now);
        return now ? "changed" : "unresolved";
      }
      await enqueueSave({ session, revision: b, keepExternal: true, content: decision.content, show });
    }
    const after = self.store.get();
    if (after.session?.path !== path) return "unresolved";
    // 決着のあと（控えの片付けを待つあいだ）に追記があっても、競合は解けている。
    if (after.session.saveState !== "conflict" && after.session.saveState !== "missing") return "resolved";
    if (after.session.saveState === "conflict" && after.incoming?.revision.contentHash !== b.contentHash) {
      markChangedLatest(null);
      return "changed";
    }
    return "unresolved";
  }

  return {
    clearTimers: clearTimersImpl,
    keepUnseen: keepUnseenImpl,
    writeLatest: writeLatestImpl,

  /** 補助機能（crash recovery）の失敗を、保存を止めずに知らせる先。App が持続する Inline banner に出す。 */
    onRecoveryWarning(listener: (message: string) => void): () => void {
      recoveryWarning = listener;
      return () => {
        if (recoveryWarning === listener) recoveryWarning = null;
      };
    },


  /**
   * Editor に未同期の入力（IME 変換中・確定直後の同期待ち）があることを知らせる。
   * 全文の `doc.toString()` は呼ばず dirty だけ立て、外部変更での自動再読込を防ぐ。
   */
    markPendingEdit(path: string, loadId: number, readText: () => string): void {
      const state = self.store.get();
      if (!state.session || state.session.path !== path || state.loadId !== loadId) return;
      if (pendingEdit && pendingEdit.path === path && pendingEdit.loadId === loadId) {
        pendingEdit.readText = readText;
        return;
      }
      const wasClean = state.session.saveState === "clean";
      pendingEdit = { path, loadId, readText, wasClean };
      if (wasClean) {
        patchSession({ saveState: "dirty" });
      }
    },

  /** 未同期の Editor 本文があれば現在のセッションへ取り込む。履歴の版と比べる前にも呼ぶ（ADR-037 §4）。 */
    syncPendingEdit(scheduleSave: boolean): void {
      const pending = pendingEdit;
      if (!pending) return;
      const state = self.store.get();
      pendingEdit = null;
      if (!state.session || state.session.path !== pending.path || state.loadId !== pending.loadId) {
        return;
      }
      const text = pending.readText();
      if (state.session.text === text) {
        if (pending.wasClean && state.session.saveState === "dirty") {
          patchSession({ saveState: "clean" });
        }
        return;
      }
      self.store.set((prev) => ({
        ...prev,
        session: prev.session
          ? {
              ...prev.session,
              text,
              saveState:
                prev.session.saveState === "conflict" ||
                prev.session.saveState === "missing" ||
                prev.session.saveState === "recovered"
                  ? prev.session.saveState
                  : "dirty",
            }
          : null,
      }));
      if (scheduleSave) scheduleAutosave();
      // 取り込んだ本文は、確定時の edit では「同じ本文」になり控えを予約しない。ここで必ず予約する。
      scheduleRecovery();
    },

  /* ---------------------------------------------------------------- *
   * Open / Close
   * ---------------------------------------------------------------- */

    async open(path: string): Promise<boolean> {
      const request = ++openRequest;
      const pending = { path, missed: null as DiskRevision | "removed" | null };
      opening.add(pending);
      try {
        for (let attempt = 0; ; attempt += 1) {
          const result = await openOnce(path, request, pending);
          if (result !== "again") return result;
          // 読んでいる間に外で変わった。読み直す（変わり続けるなら開かない。古い本文を保存済みとして出さない）。
          if (attempt >= 3) throw new NativeError("IO_ERROR");
        }
      } finally {
        opening.delete(pending);
      }
    },

  /** 破棄の許可は確認画面に出した版だけに適用する。 */
    async close(discard?: DocumentSession): Promise<boolean> {
      if (discard) {
        if (self.store.get().session !== discard || renaming || !discard.problem) return false;
        if (discard.saveState === "recovered") return false;
        try {
          return await setAside(discard, () => finishClose());
        } catch {
          return false;
        }
      }
      for (;;) {
        if (!(await self.flush()) || !canLeave()) return false;
        const session = self.store.get().session;
        if (await park()) return finishClose();
        // 「ファイルの内容に戻す」の退避や追記で文書の状態が替わっただけなら、終了要求を捨てずに
        // 新しい状態で続ける（もう一度閉じる操作を求めない）。同じ版のまま離れられないなら止まる。
        if (self.store.get().session === session) return false;
      }
    },

  /* ---------------------------------------------------------------- *
   * Crash recovery（U-014 / ADR-035）
   * ---------------------------------------------------------------- */

  /** 復元した本文で続ける。ここで初めて通常の未保存（dirty）になり、autosave が書く。 */
    acceptRecovered(): void {
      self.syncPendingEdit(false);
      if (self.store.get().session?.saveState !== "recovered") return;
      patchSession({ saveState: "dirty", problem: null });
      scheduleAutosave();
      scheduleRecovery();
    },

  /**
   * 復元した本文を捨ててディスクの版に戻す。snapshot は退避するだけで消さない。
   * 戻した本文を返す（Toast の「元に戻す」で使う）。
   */
    async discardRecovered(): Promise<string | null> {
      self.syncPendingEdit(false);
      const session = self.store.get().session;
      if (session?.saveState !== "recovered") return null;
      await self.reloadFromDisk();
      const after = self.store.get().session;
      if (after?.path !== session.path || after.saveState !== "clean") return null;
      lastDiscarded = { path: session.path, text: session.text, revision: session.revision };
      return session.text;
    },

  /** 破棄の取り消し。ディスクの版を開いたままなら、捨てた本文をもう一度復元の状態で出す。 */
    async undoDiscardRecovered(path: string, text: string): Promise<boolean> {
      const session = self.store.get().session;
      if (session?.path !== path || session.saveState !== "clean") return false;
      // 捨てる前の本文が元にした版へ戻す。今の原本の版にすると、古い控えの Ctrl+S が原本を上書きする（#76）。
      const discarded = lastDiscarded;
      const base =
        discarded?.path === path && discarded.text === text ? discarded.revision : session.revision;
      const isStale = base != null && base.contentHash !== session.revision?.contentHash;
      await queueRecovery(() => writeSnapshot(path, text, base));
      if (self.store.get().session !== session) return false;
      self.clearTimers();
      pendingEdit = null;
      stale = isStale && session.revision
        ? { path, loadId: loads + 1, disk: session.revision }
        : null;
      conflictEpoch += 1;
      recreateCandidate = null;
      self.store.set((prev) => ({
        ...prev,
        loadId: ++loads,
        session: {
          ...session,
          text,
          revision: isStale ? base : session.revision,
          saveState: "recovered",
          problem: recoveredProblem(isStale),
        },
      }));
      return true;
    },

  /* ---------------------------------------------------------------- *
   * Edit
   * ---------------------------------------------------------------- */

  /**
   * 本文が変わった。Editor / Title / Metadata の編集はすべてここへ集約する
   * （file-lifecycle.md §3: 別々の dirty flag を持たない）。
   */
    edit(text: string): void {
      const state = self.store.get();
      const { session } = state;
      const pending =
        pendingEdit &&
        session &&
        pendingEdit.path === session.path &&
        pendingEdit.loadId === state.loadId
          ? pendingEdit
          : null;
      pendingEdit = null;
      if (!session) return;
      if (session.text === text) {
        if (pending?.wasClean && session.saveState === "dirty") {
          patchSession({ saveState: "clean" });
          void clearSaved(session.path);
        }
        return;
      }
  
      self.store.set((prev) => ({
        ...prev,
        session: prev.session
          ? {
              ...prev.session,
              text,
              // 競合・外部削除・復元の確認中の追記を自動でディスクへ戻さない。
              saveState:
                prev.session.saveState === "conflict" ||
                prev.session.saveState === "missing" ||
                prev.session.saveState === "recovered"
                  ? prev.session.saveState
                  : "dirty",
            }
          : null,
      }));
  
      scheduleAutosave();
      scheduleRecovery();
    },

  /**
   * 本文（と BOM・改行コード）を履歴の版に替え、dirty にする（ADR-037 §4）。替えられたら true。
   * 保存済みの `base` から何か変わっていたら（外部変更・別の文書・入力）替えない。
   * 本文が同じでも、BOM・改行コードだけの違いを原本へ書くために dirty にする。
   */
    restore(base: DocumentSession, to: Pick<DocumentSession, "text" | "hasBom" | "lineEnding">): boolean {
      if (self.store.get().session !== base || base.saveState !== "clean") return false;
      patchSession({ ...to, saveState: "dirty" });
      scheduleAutosave();
      scheduleRecovery();
      return true;
    },

    setAutosave(enabled: boolean): void {
      if (autosave === enabled) return;
      autosave = enabled;
      if (enabled) scheduleAutosave();
      else cancelAutosave();
    },

  /* ---------------------------------------------------------------- *
   * Save
   * ---------------------------------------------------------------- */

  /** 保留中の autosave があれば即座に走らせる。Window blur / 切替 / close で呼ぶ。 */
    async flush(): Promise<boolean> {
      // 保存中の追加入力や IME 変換中の未同期入力も次の版として書く。未確定書込（isUnsettled）は
      // 外部変更・削除が届いていても canLeave と同じ基準で決着を待つ。失敗後は再試行の明示操作を待つ。
      self.syncPendingEdit(false);
      while (!canLeave()) {
        if (renaming) await renaming.catch(() => {});
        else if (isUnsettled(self.flow) || self.store.get().session?.saveState === "saving") await saveChain;
        else if (self.store.get().session?.saveState === "dirty") await self.save();
        else return false;
        self.syncPendingEdit(false);
      }
      return true;
    },

  /**
   * 保存する。
   *
   * 直列化して、autosave と Ctrl+S が同時に走らないようにする。
   */
    save(): Promise<void> {
      self.syncPendingEdit(false);
      // 復元の確認中に Ctrl+S を押したら、復元した本文で続けると選んだものとみなす。
      if (self.store.get().session?.saveState === "recovered") {
        patchSession({ saveState: "dirty", problem: null });
      }
      return enqueueSave();
    },

  /* ---------------------------------------------------------------- *
   * Rename（Title 編集もここを通る。U-006 / U-020）
   * ---------------------------------------------------------------- */

    async rename(toFilename: string): Promise<boolean> {
      const { session } = self.store.get();
      if (
        !session ||
        !(await self.flush()) ||
        !canLeave() ||
        self.store.get().session?.path !== session.path
      ) {
        return false;
      }
  
      renaming = native.renameDocument(session.path, toFilename).then(async (result) => {
        if (stale && staleFor(session)) stale.path = result.path;
        patchSession({ path: result.path, filename: result.filename, title: result.title });
        // 復元の確認中の本文は snapshot にしか無い。新しい名前の側へ付け替える（ADR-035）。
        const current = self.store.get().session;
        if (current?.saveState === "recovered" && current.path !== session.path) {
          await queueRecovery(async () => {
            await writeSnapshot(current.path, current.text, current.revision);
            await native.clearRecoverySnapshot(session.path);
          }).catch(() => {
            // Rename は完了済み。旧名の snapshot を残し、新しい名前での書き込みを再試行する。
            scheduleRecovery();
          });
        }
      });
      try {
        await renaming;
        return true;
      } finally {
        renaming = null;
      }
    },

  /* ---------------------------------------------------------------- *
   * External change（U-010 / U-022）
   * ---------------------------------------------------------------- */

  /**
   * 外部変更が届いた。
   *
   * clean なら黙って reload、dirty なら conflict。
   * dirty な内容で外部変更を上書きしない（file-lifecycle.md §11）。
   */
    async handleExternalChange(path: string, revision: DiskRevision): Promise<void> {
      const { session, incoming, loadId } = self.store.get();
      if (!session || session.path !== path) {
        noteOpening(path, revision);
        return;
      }
      // 同じ版に戻った通知も、再読込の開始後に届いたことが分かるようにする。
      lastNotification = { revision };
      const conflict = session.saveState === "conflict";
      const missing = session.saveState === "missing";
      const curFlow = self.flow;
      const noted = noteNotice(curFlow, { path, loadId }, revision, {
        current: (conflict ? incoming?.revision : session.revision) ?? null,
        stale: staleFor(session),
        conflict,
        missing,
      });
      self.flow = noted.flow;
      if (noted.verdict === "ignore" || noted.verdict === "hold") return;
      if (noted.verdict === "recheck") {
        if (missing) {
          const seq = ++recreateSeq;
          recreateCandidate = { path, loadId, seq, retryEpoch: -1 };
          await probeMissing(path, loadId, seq);
          return;
        }
        // 決着後（settled）の遅延 B 通知。統一 deleteEpoch・NOT_FOUND 非フォールバック規則を適用する（行 #50）。
        const startedDeleteEpoch = deleteEpoch;
        const startedConflictEpoch = conflictEpoch;
        const startedSeq = recreateSeq;
        const read = await readDiskRev(path);
        const latest = self.store.get();
        if (latest.session?.path !== path || latest.loadId !== loadId) return;
        if (deleteEpoch !== startedDeleteEpoch) return;
        if (read.kind === "not_found") {
          const cand = recreateCandidate;
          const keep = cand && cand.path === path && cand.loadId === loadId && cand.seq > startedSeq ? cand : null;
          patchMissing(path, loadId, true);
          if (keep) {
            keep.retryEpoch = deleteEpoch;
            recreateCandidate = keep;
            await probeMissing(path, loadId, keep.seq);
            return;
          }
          return;
        }
        if (read.kind === "error") throw read.error;
        if (conflictEpoch !== startedConflictEpoch) return;
        if (read.revision.contentHash === latest.session.revision?.contentHash) return;
        // 聞いているあいだに次の操作へ進んだ・別の版になっていたら、今の状態で照合し直す。
        if (self.flow !== curFlow || !sameRevision(read.revision, revision)) {
          return self.handleExternalChange(path, read.revision);
        }
        return applyExternalChange(path, read.revision);
      }
      return applyExternalChange(path, revision);
    },

  /**
   * 外部作成通知（`FileWatchEvent::Created`）。版情報を持たないため、開いている文書では
   * `isNoting` 中は `NoticeWindow` へ記録し、`settled` / `idle` 中は最新の `deleteEpoch` 固定で実ディスクを照会する（ADR-041 §2.3）。
   */
    async handleExternalCreate(path: string): Promise<void> {
      const { session, loadId } = self.store.get();
      if (!session || session.path !== path) return;
      const missing = session.saveState === "missing";
      const noted = noteCreate(self.flow, { path, loadId }, { missing });
      self.flow = noted.flow;
      if (noted.verdict === "hold") return;
      const seq = ++recreateSeq;
      recreateCandidate = { path, loadId, seq, retryEpoch: -1 };
      if (missing) {
        await probeMissing(path, loadId, seq);
        return;
      }
      const startedDeleteEpoch = deleteEpoch;
      const read = await readDiskRev(path);
      const latest = self.store.get();
      if (latest.session?.path !== path || latest.loadId !== loadId) return;
      if (deleteEpoch !== startedDeleteEpoch) {
        const cand = recreateCandidate;
        if (
          latest.session.saveState === "missing" &&
          cand &&
          cand.path === path &&
          cand.loadId === loadId &&
          cand.seq >= seq &&
          cand.retryEpoch !== deleteEpoch
        ) {
          cand.retryEpoch = deleteEpoch;
          await probeMissing(path, loadId, cand.seq);
        }
        return;
      }
      if (read.kind === "not_found") {
        const cand = recreateCandidate;
        const keep = cand && cand.path === path && cand.loadId === loadId && cand.seq > seq ? cand : null;
        patchMissing(path, loadId, true);
        if (keep) {
          keep.retryEpoch = deleteEpoch;
          recreateCandidate = keep;
          await probeMissing(path, loadId, keep.seq);
          return;
        }
        return;
      }
      if (read.kind === "error") throw read.error;
      return self.handleExternalChange(path, read.revision);
    },

    handleExternalDelete(path: string): void {
      const { session, loadId } = self.store.get();
      if (!session || session.path !== path) {
        noteOpening(path, "removed");
        return;
      }
      deleteEpoch += 1;
      conflictEpoch += 1;
      recreateCandidate = null;
      self.flow = noteDelete(self.flow, { path, loadId });
      self.syncPendingEdit(false);
      cancelAutosave();
      self.store.set((prev) =>
        prev.session
          ? {
              ...prev,
              incoming: null,
              session: {
                ...prev.session,
                saveState: "missing",
                problem: {
                  kind: "missing",
                  message: EXTERNAL_DELETED_MESSAGE,
                },
              },
            }
          : prev,
      );
    },

  /**
   * conflict の解決: 自分の変更を残す（ADR-041）。
   *
   * 受付スナップショット（path / loadId / session / conflictEpoch / deleteEpoch / target）を同期固定し、
   * `saveChain` 上で単一の `SaveFlow`（`idle → checking → backing_up → preparing → writing → verifying → settled`、
   * 再競合・不一致時は書込不可の `rechecking`）を駆動する。
   */
    keepMine(expected?: DiskRevision): Promise<ConflictOutcome> {
      self.syncPendingEdit(false);
      const { session, incoming, loadId } = self.store.get();
      if (session?.saveState !== "conflict") return Promise.resolve("unresolved");
      // 行 #6: 比べる画面で受付時に既に incoming ≠ B
      if (expected && (!incoming || !sameRevision(incoming.revision, expected))) {
        markChanged(session, null);
        return Promise.resolve("changed");
      }
      const accepted: KeepMineAcceptance = {
        path: session.path,
        loadId,
        session,
        conflictEpoch: conflictEpoch,
        deleteEpoch: deleteEpoch,
        target: expected ?? incoming?.revision ?? null,
      };
  
      // 行 #21・#30・#41: 進行中の二重押下は同一スナップショットのみ合流し、それ以外は即時失効。
      // ただし先行の通常 save() が failed 照会中（activeKeepMine === null）のときは saveChain へ並べる。
      if (activeKeepMine || (self.flow.phase !== "idle" && self.flow.phase !== "failed")) {
        const active = activeKeepMine;
        if (
          active &&
          self.flow.phase !== "rechecking" &&
          active.path === accepted.path &&
          active.loadId === accepted.loadId &&
          active.session === accepted.session &&
          active.conflictEpoch === accepted.conflictEpoch &&
          active.deleteEpoch === accepted.deleteEpoch &&
          sameOptionalRevision(active.target, accepted.target)
        ) {
          return active.promise;
        }
        return Promise.resolve("unresolved");
      }
  
      const run = async (): Promise<ConflictOutcome> => {
        try {
          return await runKeepMine(accepted);
        } finally {
          if (activeKeepMine?.promise === promise) activeKeepMine = null;
        }
      };
      const promise = saveChain.then(run, run);
      saveChain = promise.then(() => {}, () => {});
      activeKeepMine = { ...accepted, promise };
      return promise;
    },

  /**
   * 比べる画面を開く（ADR-038 §4）。自分の本文と、今のディスクの版 B を固定して `compare.view` に出し、同じものを返す。
   * 競合でない・待つあいだに閉じた・次の比較を始めたなら null。
   *
   * 始めた瞬間から閉じるまで `compare` を置き、Editor はこれを見て読み取り専用になる（削除・Undo・IME などの入口ごとに
   * 順序を塞がない。ADR-040）。外部の版が返らなければ `COMPARE_TIMEOUT` であきらめ、読み取り専用を外して例外を投げる。
   * 文書を閉じる・移る操作は待たせない（session が替わると `compare` も消える）。
   *
   * 開く直前の入力は、4 秒の周期を待たずに recovery snapshot へ書く（AC-T-11）。書けなくても開く
   * （比べる画面は原本も Editor も変えない。定期書込が再試行する）。
   */
    async openConflictCompare(notice?: string): Promise<ConflictCompare | null> {
      self.syncPendingEdit(false);
      const cur = self.store.get().session;
      if (cur?.saveState !== "conflict") return null;
      const { path } = cur;
      const seq = ++compareSeq;
      // 作り直すときは、新しい版がそろうまで前の画面を残す。
      self.store.set((prev) => ({ ...prev, compare: { seq, view: prev.compare?.view } }));
      let timer: ReturnType<typeof setTimeout> | undefined;
      let versions: ConflictCompare | null = null;
      try {
        versions = await Promise.race([
          readCompare(path, seq, notice),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(Object.assign(new NativeError("IO_ERROR"), { message: COMPARE_TIMEOUT_MESSAGE })), COMPARE_TIMEOUT);
          }),
        ]);
      } catch (error) {
        // 閉じたあと・次の比較を始めたあとの失敗は、もう関係が無い。
        if (self.store.get().compare?.seq === seq) throw error;
      } finally {
        clearTimeout(timer);
        if (!versions && self.store.get().compare?.seq === seq) self.closeCompare();
      }
      return versions;
    },

  /** 比べる画面を閉じる・開くのをやめる。何も決めない（両方の本文は残っている）。 */
    closeCompare(): void {
      // 閉じ済みなら知らせない（閉じたことを購読の中で受けて、もう一度閉じても止まる）。
      self.store.set((prev) => (prev.compare ? { ...prev, compare: undefined } : prev));
    },

  /**
   * 比べる画面からの決定（ADR-038 §3）。`b` は開いたときの外部の版。
   *
   * - `"mine"`: すべて自分の版。「自分の変更を残す」と同じく、B を履歴に残してから自分の本文を書く
   * - `"theirs"`: すべて外部の版。自分の本文を `discarded/` へ退避してから読み直す。読んだ版が B でなければ入れない
   * - 文字列: 部分的に取り込んだ結果。(1) 自分の本文を `discarded/` へ退避 → (2) 書く直前にディスクを B と照合
   *   → (3) 保存 command が B を履歴に残し、同じ command の中で結果を書く。成功するまで Editor の本文は変えない。
   *   決着した瞬間に `show` で Editor へ入れる。それまで Editor は読み取り専用（`deciding`）
   */
    async decideConflict(
      b: DiskRevision,
      decision: "mine" | "theirs" | { content: string },
      show?: ShowDecided,
    ): Promise<ConflictDecision> {
      const startedLoadId = self.store.get().loadId;
      let outcome: ConflictOutcome;
      try {
        outcome = await runDecision(b, decision, show);
      } catch {
        // ディスクを読めない・照合できない。決めずに競合のまま（原本も本文も変えていない）。
        outcome = "unresolved";
        const latest = self.store.get().session;
        if (latest?.saveState === "conflict") {
          patchSession({ problem: { kind: "conflict", message: "ファイルの今の内容を確かめられないため、決めませんでした。" } });
        }
      } finally {
        // 書かずに戻ったときも、読み取り専用のまま残さない。
        if (self.store.get().deciding) self.store.set((prev) => ({ ...prev, deciding: false }));
      }
      // 決まらずに戻るなら、どの段で止まっても（C の通知・削除・照合や保存の失敗）live の控えを今の本文にする。
      // 部分決定は先に退避するので、live が空のことがある。
      const undecided = self.store.get().session;
      if (undecided && outcome !== "resolved") await queueRecovery(() => self.writeLatest(undecided.path));
      const { session, loadId } = self.store.get();
      const content = typeof decision === "object" ? decision.content : null;
      return {
        outcome,
        apply:
          content != null && loadId === startedLoadId && session?.text === content
            ? content
            : null,
      };
    },

  /**
   * 外部変更の読み込み失敗からの再試行（ADR-036 §2.2(B)）。
   * ディスクの現在の版を外部変更の通知として扱い直す。clean なら読み直し、
   * 失敗後に打鍵して dirty なら競合へ回し、「自分の変更を残す / ディスクから再読込」を明示的に選ばせる。
   * 未保存の本文を確認なしにディスクの内容で置き換えない（reloadFromDisk を直接呼ばない）。
   */
    async retryExternalChange(path: string): Promise<void> {
      const revision = await native.documentRevision(path);
      await self.handleExternalChange(path, revision);
    },

  /**
   * 自動再読込と明示的な競合解消の両方で、読込開始時と同じ版だけを置き換える。
   *
   * `expected` は比べる画面を開いたときの外部の版 B。読んだ版が B でなければ入れず、選び直させる（AC-T-7 / AC-T-8）。
   */
    async reloadFromDisk(expected?: DiskRevision): Promise<void> {
      const { session } = self.store.get();
      if (!session) return;
      const request = ++reloadRequest;
      const before = lastNotification;
      const doc = await native.readDocument(session.path);
      if (expected && doc.revision.contentHash !== expected.contentHash) {
        if (request === reloadRequest && self.store.get().session === session) markChanged(session, doc.revision);
        return;
      }
      // 読込・退避中に通知が来た場合、直前の競合と同じ版でも読んだ本文とは異なり得る。
      const stillCurrent = () =>
        request === reloadRequest &&
        self.store.get().session === session &&
        (lastNotification === before ||
          lastNotification?.revision.contentHash === doc.revision.contentHash);
      const finishReload = () => {
        if (!stillCurrent()) return false;
        self.clearTimers();
        pendingEdit = null;
        conflictEpoch += 1;
        recreateCandidate = null;
        self.store.set({
          loadId: ++loads,
          incoming: null,
          session: {
            ...session,
            text: doc.content,
            hasBom: doc.hasBom,
            lineEnding: doc.lineEnding,
            revision: doc.revision,
            saveState: "clean",
            problem: null,
          },
        });
        return true;
      };
      if (session.saveState === "clean") {
        finishReload();
        return;
      }
      if (!stillCurrent()) return;
      let movedTo: DiskRevision | null = null;
      await setAside(session, async (unchanged) => {
        if (expected) {
          // 退避の書き込み中に、通知の届かない C に替わっていないか。替わっていたら読んだ B を入れない（AC-T-7 / AC-T-8）。
          const now = await native.documentRevision(session.path).catch(() => null);
          if (!now || now.contentHash !== doc.revision.contentHash) {
            movedTo = now;
            return false;
          }
          if (!unchanged()) return false;
        }
        return finishReload();
      });
      const cur = self.store.get().session;
      if (movedTo && cur?.path === session.path && cur.saveState === "conflict") {
        markChangedLatest(movedTo);
      }
    },

  /** save_error からの再試行。 */
    async retry(): Promise<void> {
      if (self.store.get().session?.saveState !== "save_error") return;
      await self.save();
    },
  };
}


export class DocumentService {
  readonly store = new Store<DocumentState>(EMPTY);
  protected flow: SaveFlow = IDLE;
  protected unseen: UnseenBody | null = null;
  protected snapshotMayExist = false;
  private readonly _: ReturnType<typeof initDocumentService>;

  constructor() {
    this._ = initDocumentService(this as unknown as DocumentServiceHost);
  }

  get session(): DocumentSession | null {
    return this.store.get().session;
  }

  protected clearTimers(): void {
    return this._.clearTimers();
  }

  protected keepUnseen(): Promise<boolean> {
    return this._.keepUnseen();
  }

  protected writeLatest(path: string): Promise<string | undefined> {
    return this._.writeLatest(path);
  }

  onRecoveryWarning(listener: (message: string) => void): () => void {
    return this._.onRecoveryWarning(listener);
  }

  markPendingEdit(path: string, loadId: number, readText: () => string): void {
    return this._.markPendingEdit(path, loadId, readText);
  }

  syncPendingEdit(scheduleSave: boolean): void {
    return this._.syncPendingEdit(scheduleSave);
  }

  open(path: string): Promise<boolean> {
    return this._.open(path);
  }

  close(discard?: DocumentSession): Promise<boolean> {
    return this._.close(discard);
  }

  acceptRecovered(): void {
    return this._.acceptRecovered();
  }

  discardRecovered(): Promise<string | null> {
    return this._.discardRecovered();
  }

  undoDiscardRecovered(path: string, text: string): Promise<boolean> {
    return this._.undoDiscardRecovered(path, text);
  }

  edit(text: string): void {
    return this._.edit(text);
  }

  restore(
    base: DocumentSession,
    to: Pick<DocumentSession, "text" | "hasBom" | "lineEnding">,
  ): boolean {
    return this._.restore(base, to);
  }

  setAutosave(enabled: boolean): void {
    return this._.setAutosave(enabled);
  }

  flush(): Promise<boolean> {
    return this._.flush();
  }

  save(): Promise<void> {
    return this._.save();
  }

  rename(toFilename: string): Promise<boolean> {
    return this._.rename(toFilename);
  }

  handleExternalChange(path: string, revision: DiskRevision): Promise<void> {
    return this._.handleExternalChange(path, revision);
  }

  handleExternalCreate(path: string): Promise<void> {
    return this._.handleExternalCreate(path);
  }

  handleExternalDelete(path: string): void {
    return this._.handleExternalDelete(path);
  }

  keepMine(expected?: DiskRevision): Promise<ConflictOutcome> {
    return this._.keepMine(expected);
  }

  openConflictCompare(notice?: string): Promise<ConflictCompare | null> {
    return this._.openConflictCompare(notice);
  }

  closeCompare(): void {
    return this._.closeCompare();
  }

  decideConflict(
    b: DiskRevision,
    decision: "mine" | "theirs" | { content: string },
    show?: ShowDecided,
  ): Promise<ConflictDecision> {
    return this._.decideConflict(b, decision, show);
  }

  retryExternalChange(path: string): Promise<void> {
    return this._.retryExternalChange(path);
  }

  reloadFromDisk(expected?: DiskRevision): Promise<void> {
    return this._.reloadFromDisk(expected);
  }

  retry(): Promise<void> {
    return this._.retry();
  }
}

export const documentService = new DocumentService();

export type { DiskRevision, LineEnding };
