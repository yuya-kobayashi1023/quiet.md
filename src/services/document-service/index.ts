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
  answerWrite,
  beginWrite,
  failWrite,
  finishWrite,
  isUnsettled,
  noteNotice,
  sameRevision,
  sendWrite,
  settleWrite,
  settled,
  takeNotice,
  type DiskCheck,
  type FlowKey,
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

export class DocumentService {
  readonly store = new Store<DocumentState>(EMPTY);

  private autosaveTimer: ReturnType<typeof setTimeout> | null = null;
  private recoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private saveChain: Promise<unknown> = Promise.resolve();
  private recoveryChain: Promise<void> = Promise.resolve();
  // 削除が成功を返しても消えていないことがある（#76 の障害注入）。削除を依頼しただけでは false にせず、
  // 次の保存の前に読み直して確かめる。
  private snapshotMayExist = false;
  /** 「ファイルの内容に戻す」で捨てた本文と、その本文が元にした版。「元に戻す」で版ごと戻す（#76）。 */
  private lastDiscarded: { path: string; text: string; revision: DiskRevision | null } | null = null;
  /**
   * 原本より古い版を元にした本文を開いている（#76）。disk は開いたときの原本の版。
   * 同じ版の通知で競合にしない・競合の文言・「自分の変更を残す」の退避に使う。読込し直すと loadId で外れる。
   */
  private stale: { path: string; loadId: number; disk: DiskRevision } | null = null;

  private staleFor(session: DocumentSession): DiskRevision | null {
    const stale = this.stale;
    return stale?.path === session.path && stale.loadId === this.store.get().loadId
      ? stale.disk
      : null;
  }
  private openRequest = 0;
  private compareSeq = 0;
  private reloadRequest = 0;
  /** 外部変更の通知で始めた最後の読み直し。 */
  private externalReload: Promise<void> = Promise.resolve();
  private lastNotification: { revision: DiskRevision } | null = null;
  /**
   * 原本への書込の状態機械（domain/document/save-flow.ts）。画面の saveState とは別に、書けたかどうか・書けたあと
   * 外で変わったかが決まるまでの本文と通知を持つ。書込は saveChain で直列なので、同時に 1 つしかない。
   */
  private flow: SaveFlow = IDLE;
  private ops = 0;
  /**
   * 書けたが画面に出ていない本文（不変条件は save-flow.ts）。生まれるのは書けた応答の 1 か所、
   * 消すのは画面に出したとき（publishWritten の reveal）と控えに残したとき（keepUnseen）だけ。
   */
  private unseen: UnseenBody | null = null;
  /**
   * 開いている途中の open() ごとの、読み込み中にその文書へ最後に届いた通知（変更の版・削除）。
   * 読んだ版と違えば、公開する前に読み直す。ほかのファイルの通知や、同じ文書を続けて開いた別の open() の
   * 後始末で失わない（PR #117 再々々々レビュー P1）。
   */
  private opening = new Set<{ path: string; missed: DiskRevision | "removed" | null }>();
  private loads = 0;
  private renaming: Promise<void> | null = null;
  private autosave = true;
  private recoveryWarning: ((message: string) => void) | null = null;
  /**
   * Editor が IME 変換中や確定直後の同期待ちで未送信の変更を持っている状態。
   * 変換中の毎打鍵で全文シリアライズせずに dirty 保護（外部変更時の自動再読込抑止・
   * 切替/保存/競合時の取り込み）を行うために使う。
   */
  private pendingEdit: {
    path: string;
    loadId: number;
    readText: () => string;
    wasClean: boolean;
  } | null = null;

  /** 補助機能（crash recovery）の失敗を、保存を止めずに知らせる先。App が持続する Inline banner に出す。 */
  onRecoveryWarning(listener: (message: string) => void): () => void {
    this.recoveryWarning = listener;
    return () => {
      if (this.recoveryWarning === listener) this.recoveryWarning = null;
    };
  }

  get session(): DocumentSession | null {
    return this.store.get().session;
  }

  private hasPendingEditFor(path: string): boolean {
    return (
      this.pendingEdit != null &&
      this.pendingEdit.path === path &&
      this.pendingEdit.loadId === this.store.get().loadId
    );
  }

  /**
   * Editor に未同期の入力（IME 変換中・確定直後の同期待ち）があることを知らせる。
   * 全文の `doc.toString()` は呼ばず dirty だけ立て、外部変更での自動再読込を防ぐ。
   */
  markPendingEdit(path: string, loadId: number, readText: () => string): void {
    const state = this.store.get();
    if (!state.session || state.session.path !== path || state.loadId !== loadId) return;
    if (this.pendingEdit && this.pendingEdit.path === path && this.pendingEdit.loadId === loadId) {
      this.pendingEdit.readText = readText;
      return;
    }
    const wasClean = state.session.saveState === "clean";
    this.pendingEdit = { path, loadId, readText, wasClean };
    if (wasClean) {
      this.patchSession({ saveState: "dirty" });
    }
  }

  /** 未同期の Editor 本文があれば現在のセッションへ取り込む。 */
  private syncPendingEdit(scheduleSave: boolean): void {
    const pending = this.pendingEdit;
    if (!pending) return;
    const state = this.store.get();
    this.pendingEdit = null;
    if (!state.session || state.session.path !== pending.path || state.loadId !== pending.loadId) {
      return;
    }
    const text = pending.readText();
    if (state.session.text === text) {
      if (pending.wasClean && state.session.saveState === "dirty") {
        this.patchSession({ saveState: "clean" });
      }
      return;
    }
    this.store.set((prev) => ({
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
    if (scheduleSave) this.scheduleAutosave();
    // 取り込んだ本文は、確定時の edit では「同じ本文」になり控えを予約しない。ここで必ず予約する。
    this.scheduleRecovery();
  }

  /* ---------------------------------------------------------------- *
   * Open / Close
   * ---------------------------------------------------------------- */

  async open(path: string): Promise<boolean> {
    const request = ++this.openRequest;
    const pending = { path, missed: null as DiskRevision | "removed" | null };
    this.opening.add(pending);
    try {
      for (let attempt = 0; ; attempt += 1) {
        const result = await this.openOnce(path, request, pending);
        if (result !== "again") return result;
        // 読んでいる間に外で変わった。読み直す（変わり続けるなら開かない。古い本文を保存済みとして出さない）。
        if (attempt >= 3) throw new NativeError("IO_ERROR");
      }
    } finally {
      this.opening.delete(pending);
    }
  }

  private async openOnce(
    path: string,
    request: number,
    pending: { missed: DiskRevision | "removed" | null },
  ): Promise<boolean | "again"> {
    if (!(await this.flush()) || request !== this.openRequest) return false;
    if (this.session?.path === path) return true;
    pending.missed = null;
    const doc = await native.readDocument(path);
    const snapshot = await this.queueRecovery(() => this.findRecovery(doc.path, doc.content));
    // IO の間も編集できる。最後に選んだ文書だけを、保存完了後に反映する。
    if (request !== this.openRequest || !(await this.flush())) return false;
    if (request !== this.openRequest || !this.canLeave) return false;
    if (!(await this.park()) || request !== this.openRequest) return false;
    this.clearTimers();
    this.pendingEdit = null;
    this.snapshotMayExist = snapshot != null;
    const recovered = snapshot == null || snapshot.content === doc.content ? null : snapshot;
    // 控えが元にした版から原本が変わっていたら、復元した本文はその版を基準に保存する。
    // Ctrl+S（復元の承認）でも保存は競合になり、保存済みの新版や外の変更を上書きしない（#76）。
    // 版情報の無い v0.1.9 の控えは、控えを書いた後に原本が更新されていれば同じく古いものとして扱う。
    const base =
      recovered == null
        ? null
        : recovered.base ??
          (recovered.savedAt < doc.revision.modifiedAt ? UNKNOWN_BASE(recovered.savedAt) : null);
    const stale = base != null && base.contentHash !== doc.revision.contentHash;
    // 公開する直前（同期）に、読んでいる間に届いた通知を確かめる。読んだ版と違えば公開せずに読み直す。
    // 消えていれば読み直しが NOT_FOUND になる（削除のあとすぐ作り直されていれば、その版を開く）。
    const { missed } = pending;
    if (missed === "removed" || (missed && !sameRevision(missed, doc.revision))) return "again";
    this.stale = stale ? { path: doc.path, loadId: this.loads + 1, disk: doc.revision } : null;
    this.store.set({
      loadId: ++this.loads,
      session: {
        path: doc.path,
        filename: doc.filename,
        title: titleOf(doc.filename),
        text: recovered?.content ?? doc.content,
        hasBom: doc.hasBom,
        lineEnding: doc.lineEnding,
        revision: stale ? base : doc.revision,
        saveState: recovered != null ? "recovered" : "clean",
        problem: recovered != null ? recoveredProblem(stale) : null,
      },
      incoming: null,
    });
    return true;
  }

  /** 定期書込が退避や保存後の削除を追い越して古い版を復活させないよう、順番に処理する。 */
  private queueRecovery<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.recoveryChain.then(operation);
    this.recoveryChain = result.then(() => {}, () => {});
    return result;
  }

  /**
   * 前回クラッシュしたときの未保存の本文（U-014 / ADR-035）。
   *
   * ディスクと同じ中身なら守るものが無いので、黙って片付ける。
   * 読めなくても文書は開く（recovery は補助機能）。
   */
  private async findRecovery(path: string, disk: string): Promise<RecoverySnapshot | null> {
    const snapshot = await native.readRecoverySnapshot(path).catch(() => null);
    if (!snapshot) return null;
    if (snapshot.content === disk) {
      await native.clearRecoverySnapshot(path).catch(() => {});
    }
    return snapshot;
  }

  /** `base` は本文が元にしたディスクの版（session.revision）。再起動後の保存の照合に使う（#76）。 */
  private writeSnapshot(path: string, content: string, base: DiskRevision | null): Promise<void> {
    this.snapshotMayExist = true;
    return native.writeRecoverySnapshot(path, content, base);
  }

  /**
   * まだ保存できていない今の本文を、定期書込を待たずに live の snapshot へ書く。queueRecovery の中から呼ぶ。
   * 書けなければ次の周期で書き直す（recovery は補助機能なので、呼び出し元の処理は止めない）。
   * 書こうとした本文を返す。
   */
  private async writeLatest(path: string): Promise<string | undefined> {
    const latest = this.session;
    if (latest?.path !== path || latest.saveState === "clean") return;
    await this.writeSnapshot(path, latest.text, latest.revision).catch(() => {
      this.recoveryWarning?.(RECOVERY_WARNING);
      this.scheduleRecovery();
    });
    return latest.text;
  }

  /**
   * 保存できたので控えを消す。順番や応答を待つあいだに保存済みでなくなったら（追記・外での削除）、控えは今の原稿の
   * ものなので、消さないか書き直す。
   */
  private clearSaved(path: string): Promise<void> {
    return this.queueRecovery(async () => {
      if (this.session?.path === path && this.session.saveState !== "clean") return;
      await native.clearRecoverySnapshot(path);
      await this.writeLatest(path);
    }).catch(() => {});
  }

  /**
   * 画面に出ていない書けた本文を `discarded/` に残す。queueRecovery の中から呼ぶ。live の控えには触れない
   * （live に置くのは今の画面の原稿だけ。途中で落ちても原稿を失わない。ADR-040）。
   * 残せなければ持ち続けて次の周期でやり直し、false を返す（呼び出し元は競合を終えない）。
   */
  private async keepUnseen(): Promise<boolean> {
    const { unseen } = this;
    // 決着するまでは、これから画面に出るかもしれない。
    if (!unseen || isUnsettled(this.flow)) return true;
    try {
      await native.setAsideBody(unseen.path, unseen.content, unseen.base);
      this.unseen = null;
    } catch {
      this.recoveryWarning?.(RECOVERY_WARNING);
      this.scheduleRecovery();
    }
    return !this.unseen;
  }

  /**
   * 復元した本文は、選ぶまでディスクへ書かない代わりに、文書を離れても snapshot に残す。
   * 次に開いたときにもう一度出す（ADR-035）。残せなければ離れない。
   */
  private async park(): Promise<boolean> {
    const session = this.session;
    if (session?.saveState !== "recovered") return true;
    try {
      await this.queueRecovery(async () => {
        // 待っている間に「ファイルの内容に戻す」が完了したら復元候補を作り直さない。
        if (this.session === session) {
          await this.writeSnapshot(session.path, session.text, session.revision);
        }
      });
    } catch {
      if (this.session === session) {
        this.patchSession({
          problem: { kind: "recovered", message: "復元した内容を退避できません。ファイルには書き込んでいません。" },
        });
      }
      return false;
    }
    // 書いている間に入力されたら、その版はまだ snapshot に無い。
    return this.session === session && this.canLeave;
  }

  private get canLeave(): boolean {
    const path = this.session?.path;
    return (
      !this.renaming &&
      !isUnsettled(this.flow) &&
      (!this.session ||
        ((this.session.saveState === "clean" || this.session.saveState === "recovered") &&
          !this.hasPendingEditFor(path!)))
    );
  }

  /** 破棄の許可は確認画面に出した版だけに適用する。 */
  async close(discard?: DocumentSession): Promise<boolean> {
    if (discard) {
      if (this.session !== discard || this.renaming || !discard.problem) return false;
      if (discard.saveState === "recovered") return false;
      try {
        return await this.setAside(discard, () => this.finishClose());
      } catch {
        return false;
      }
    }
    for (;;) {
      if (!(await this.flush()) || !this.canLeave) return false;
      const session = this.session;
      if (await this.park()) return this.finishClose();
      // 「ファイルの内容に戻す」の退避や追記で文書の状態が替わっただけなら、終了要求を捨てずに
      // 新しい状態で続ける（もう一度閉じる操作を求めない）。同じ版のまま離れられないなら止まる。
      if (this.session === session) return false;
    }
  }

  private finishClose(): boolean {
    ++this.openRequest;
    this.clearTimers();
    this.pendingEdit = null;
    this.store.set(EMPTY);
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
  private async setAside(
    session: DocumentSession,
    commit: (unchanged: () => boolean) => boolean | Promise<boolean>,
    keepLive = false,
  ): Promise<boolean> {
    while (isUnsettled(this.flow)) await this.saveChain;
    return this.queueRecovery(async () => {
      // conflict / recovered 中の IME 入力は、同期するまで session の参照が変わらない。
      const unchanged = () => {
        if (this.session !== session) return false;
        this.syncPendingEdit(true);
        return this.session === session;
      };
      if (!unchanged()) return false;
      if (!(await this.keepUnseen())) throw new NativeError("IO_ERROR");
      await this.writeSnapshot(session.path, session.text, session.revision);
      if (!unchanged()) return false;
      let committed = false;
      try {
        if (keepLive) await native.setAsideBody(session.path, session.text, session.revision);
        else {
          await native.discardRecoverySnapshot(session.path);
          this.snapshotMayExist = false;
        }
        committed = unchanged() && (await commit(unchanged));
        return committed;
      } finally {
        // 退避後に追記や IME 入力・外部変更が見つかって中止した、または失敗した（失敗の応答でも退避は済んで
        // いることがある）。live の snapshot は空かもしれないので、定期書込を待たずに残す。
        if (!committed) await this.writeLatest(session.path);
      }
    });
  }

  /* ---------------------------------------------------------------- *
   * Crash recovery（U-014 / ADR-035）
   * ---------------------------------------------------------------- */

  /** 復元した本文で続ける。ここで初めて通常の未保存（dirty）になり、autosave が書く。 */
  acceptRecovered(): void {
    this.syncPendingEdit(false);
    if (this.session?.saveState !== "recovered") return;
    this.patchSession({ saveState: "dirty", problem: null });
    this.scheduleAutosave();
    this.scheduleRecovery();
  }

  /**
   * 復元した本文を捨ててディスクの版に戻す。snapshot は退避するだけで消さない。
   * 戻した本文を返す（Toast の「元に戻す」で使う）。
   */
  async discardRecovered(): Promise<string | null> {
    this.syncPendingEdit(false);
    const session = this.session;
    if (session?.saveState !== "recovered") return null;
    await this.reloadFromDisk();
    if (this.session?.path !== session.path || this.session.saveState !== "clean") return null;
    this.lastDiscarded = { path: session.path, text: session.text, revision: session.revision };
    return session.text;
  }

  /** 破棄の取り消し。ディスクの版を開いたままなら、捨てた本文をもう一度復元の状態で出す。 */
  async undoDiscardRecovered(path: string, text: string): Promise<boolean> {
    const session = this.session;
    if (session?.path !== path || session.saveState !== "clean") return false;
    // 捨てる前の本文が元にした版へ戻す。今の原本の版にすると、古い控えの Ctrl+S が原本を上書きする（#76）。
    const discarded = this.lastDiscarded;
    const base =
      discarded?.path === path && discarded.text === text ? discarded.revision : session.revision;
    const stale = base != null && base.contentHash !== session.revision?.contentHash;
    await this.queueRecovery(() => this.writeSnapshot(path, text, base));
    if (this.session !== session) return false;
    this.clearTimers();
    this.pendingEdit = null;
    this.stale = stale && session.revision
      ? { path, loadId: this.loads + 1, disk: session.revision }
      : null;
    this.store.set((prev) => ({
      ...prev,
      loadId: ++this.loads,
      session: {
        ...session,
        text,
        revision: stale ? base : session.revision,
        saveState: "recovered",
        problem: recoveredProblem(stale),
      },
    }));
    return true;
  }

  /* ---------------------------------------------------------------- *
   * Edit
   * ---------------------------------------------------------------- */

  /**
   * 本文が変わった。Editor / Title / Metadata の編集はすべてここへ集約する
   * （file-lifecycle.md §3: 別々の dirty flag を持たない）。
   */
  edit(text: string): void {
    const state = this.store.get();
    const { session } = state;
    const pending =
      this.pendingEdit &&
      session &&
      this.pendingEdit.path === session.path &&
      this.pendingEdit.loadId === state.loadId
        ? this.pendingEdit
        : null;
    this.pendingEdit = null;
    if (!session) return;
    if (session.text === text) {
      if (pending?.wasClean && session.saveState === "dirty") {
        this.patchSession({ saveState: "clean" });
        void this.clearSaved(session.path);
      }
      return;
    }

    this.store.set((prev) => ({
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

    this.scheduleAutosave();
    this.scheduleRecovery();
  }

  /** 未同期の入力を取り込んだ、今の文書。履歴の版と比べる前に呼ぶ（ADR-037 §4）。 */
  synced(): DocumentSession | null {
    this.syncPendingEdit(true);
    return this.session;
  }

  /**
   * 本文（と BOM・改行コード）を履歴の版に替え、dirty にする（ADR-037 §4）。替えられたら true。
   * 保存済みの `base` から何か変わっていたら（外部変更・別の文書・入力）替えない。
   * 本文が同じでも、BOM・改行コードだけの違いを原本へ書くために dirty にする。
   */
  restore(base: DocumentSession, to: Pick<DocumentSession, "text" | "hasBom" | "lineEnding">): boolean {
    if (this.session !== base || base.saveState !== "clean") return false;
    this.patchSession({ ...to, saveState: "dirty" });
    this.scheduleAutosave();
    this.scheduleRecovery();
    return true;
  }

  setAutosave(enabled: boolean): void {
    if (this.autosave === enabled) return;
    this.autosave = enabled;
    if (enabled) this.scheduleAutosave();
    else this.cancelAutosave();
  }

  private cancelAutosave(): void {
    if (this.autosaveTimer) clearTimeout(this.autosaveTimer);
    this.autosaveTimer = null;
  }

  private scheduleAutosave(): void {
    const { session } = this.store.get();
    if (!this.autosave || session?.saveState !== "dirty") return;
    this.cancelAutosave();
    this.autosaveTimer = setTimeout(() => {
      void this.enqueueSave();
    }, AUTOSAVE_DELAY);
  }

  private scheduleRecovery(): void {
    if (this.recoveryTimer) return;
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = null;
      const { session } = this.store.get();
      if (session && session.saveState !== "clean") {
        void this.queueRecovery(async () => {
          await this.keepUnseen();
          if (this.session === session) {
            await this.writeSnapshot(session.path, session.text, session.revision);
          }
        }).catch(() => {
          // recovery は補助機能。失敗しても本編集を止めない。ただし次の入力を待たずに、次の周期でもう一度書く
          // （書けないまま入力が止まると、控えが無いままになる。G-063 のモデル検査で見つけた）。
          if (this.session?.path === session.path && this.session.saveState !== "clean") this.scheduleRecovery();
        });
      }
    }, RECOVERY_INTERVAL);
  }

  private clearTimers(): void {
    this.cancelAutosave();
    if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
    this.recoveryTimer = null;
  }

  /* ---------------------------------------------------------------- *
   * Save
   * ---------------------------------------------------------------- */

  /** 保留中の autosave があれば即座に走らせる。Window blur / 切替 / close で呼ぶ。 */
  async flush(): Promise<boolean> {
    // 保存中の追加入力や IME 変換中の未同期入力も次の版として書く。失敗後は再試行の明示操作を待つ。
    this.syncPendingEdit(false);
    while (!this.canLeave) {
      if (this.renaming) await this.renaming.catch(() => {});
      else if (this.session?.saveState === "saving") await this.saveChain;
      else if (this.session?.saveState === "dirty") await this.save();
      else return false;
      this.syncPendingEdit(false);
    }
    return true;
  }

  /**
   * 保存する。
   *
   * 直列化して、autosave と Ctrl+S が同時に走らないようにする。
   */
  save(): Promise<void> {
    this.syncPendingEdit(false);
    // 復元の確認中に Ctrl+S を押したら、復元した本文で続けると選んだものとみなす。
    if (this.session?.saveState === "recovered") {
      this.patchSession({ saveState: "dirty", problem: null });
    }
    return this.enqueueSave();
  }

  private enqueueSave(backup?: ConflictResolution): Promise<void> {
    const run = async () => {
      if (this.renaming) await this.renaming.catch(() => {});
      if (backup) {
        // 画面に出ていない書けた本文を控えに残せないうちは、競合を終えない。
        if (this.unseen && !(await this.queueRecovery(() => this.keepUnseen()))) {
          if (this.session?.saveState === "conflict") {
            this.patchSession({ problem: { kind: "conflict", message: NOT_KEPT_MESSAGE } });
          }
          return;
        }
        // 退避した版を上書きできるのは、選択時の競合に対する今回の保存だけ。
        this.syncPendingEdit(false);
        if (this.session !== backup.session) return;
        // 基準版は A のまま。解消中の外部の版 B は flow が持つ（incoming を消したあとに届く B の通知を、
        // A と比べて新しい変更と誤り、保存の結果を競合で覆わないようにする）。
        this.store.set((prev) => ({
          ...prev,
          incoming: null,
          session: { ...backup.session, saveState: "dirty", problem: null },
        }));
      }
      await this.performSave(backup);
    };
    this.saveChain = this.saveChain.then(run, run);
    return this.saveChain as Promise<void>;
  }

  /** この操作の文書がまだ開いているか。応答を受け取ったら、状態を変える前に必ず確かめる。 */
  private sessionFor(key: FlowKey): DocumentSession | null {
    const { loadId, session } = this.store.get();
    if (this.flow.phase === "idle" || this.flow.write.op !== key.op) return null;
    return loadId === key.loadId && session?.path === key.path ? session : null;
  }

  private async performSave(resolution?: ConflictResolution): Promise<void> {
    this.cancelAutosave();
    const { session, loadId } = this.store.get();
    if (!session) return;
    if (session.saveState !== "dirty" && session.saveState !== "save_error") return;

    // 保存する内容を先に固定する。保存中の入力は次の dirty として扱う。
    // 比べる画面で組み立てた本文は、決着してから session.text に入れる（ADR-038 §3）。
    const content = resolution?.content ?? session.text;
    const key: FlowKey = { path: session.path, loadId, op: ++this.ops };
    this.flow = beginWrite({
      ...key,
      content,
      shown: session.text,
      composed: resolution?.content != null,
      resolves: resolution?.revision ?? null,
    });
    this.patchSession({ saveState: "saving", problem: null });
    try {
      if (!(await this.prepareSnapshot(key, session))) return;
      this.flow = sendWrite(this.flow, key);
      const written = await native.saveDocument({
        path: session.path,
        content,
        lineEnding: session.lineEnding,
        hasBom: session.hasBom,
        // 退避できた外部版は保存時の照合だけに使い、原稿の基準版にはしない。
        expectedRevision: resolution?.revision ?? session.revision,
        ...(resolution?.keepExternal ? { keepExternal: true } : {}),
      });
      this.flow = answerWrite(this.flow, key, written);
      if (resolution?.content != null) this.unseen = { path: key.path, content, base: session.revision };
      await this.publishWritten(key, written, await this.checkDisk(key, written), resolution?.show);
    } catch (raw) {
      await this.publishFailure(key, raw instanceof NativeError ? raw : new NativeError("IO_ERROR"), resolution);
    } finally {
      this.flow = finishWrite(this.flow, key);
      // どの決着を通っても、画面に出なかった本文はここで控えに残す。
      if (this.unseen) await this.queueRecovery(() => this.keepUnseen());
    }
  }

  /**
   * 書く前の控え。原本の置換後に停止したり削除に失敗したりしても、旧版を復元候補にしない。
   * 先行する定期書込を待ち、既存の snapshot だけを今の画面の原稿（追記が無ければ保存予定の本文）に更新する。
   * 追記があれば追記を、部分的な取り込みなら決める前の原稿を残す。保存予定の本文で上書きしない（ADR-040）。
   * この更新も削除もできなかった場合は、snapshot に残る元にした版（base）が再起動後の
   * 上書きを止める（#76。open() を参照）。
   * recovery は補助機能（file-lifecycle.md §14）。App Data 側の失敗では原本の保存を止めず、警告だけ出す。
   * 保存後の削除は通常どおり試み、snapshotMayExist は立てたままにして次の保存でも確かめる。
   *
   * 書いてよければ true。待っているあいだに競合・削除になっていたら書かない。
   */
  private async prepareSnapshot(key: FlowKey, session: DocumentSession): Promise<boolean> {
    await this.queueRecovery(async () => {
      if (!this.snapshotMayExist) return;
      const previous = await native.readRecoverySnapshot(session.path);
      this.snapshotMayExist = previous != null;
      const { text } = this.sessionFor(key) ?? session;
      if (previous && previous.content !== text) {
        await this.writeSnapshot(session.path, text, session.revision);
      }
    }).catch(() => {
      this.snapshotMayExist = true;
      this.recoveryWarning?.(RECOVERY_WARNING);
    });
    const ready = this.sessionFor(key);
    if (ready && ready.saveState !== "missing" && ready.saveState !== "conflict") return true;
    await this.queueRecovery(() => this.writeLatest(key.path));
    return false;
  }

  /**
   * 書けたあと、応答までに届いた通知があればディスクに聞く。聞いているあいだに届いた通知もあれば、無くなるまで聞き直す。
   * 画面は saving（または知らせ済みの競合・削除）のままで、離れられない。
   */
  private async checkDisk(key: FlowKey, written: DiskRevision): Promise<DiskCheck> {
    for (;;) {
      const taken = takeNotice(this.flow, key);
      this.flow = taken.flow;
      if (!taken.notice) return { kind: "same" };
      const now = await native.documentRevision(key.path).catch(() => null);
      if (!now) return { kind: "unknown", revision: taken.notice };
      if (!sameRevision(now, written)) return { kind: "changed", revision: now };
    }
  }

  /**
   * 書けた本文の決着を、画面・控えへ移す。session の公開・Editor への反映・flow の決着は同じ同期区間で行う。
   * あいだに await を入れない（入れると、決める前の本文への追記が結果を上書きする）。
   */
  private async publishWritten(
    key: FlowKey,
    written: DiskRevision,
    check: DiskCheck,
    show?: ShowDecided,
  ): Promise<void> {
    // 未同期の入力は、組み立てた本文を画面に出す前に取り込む（あとから古い Editor の本文で覆わない）。
    if (this.flow.phase === "verifying" && this.flow.write.composed) this.syncPendingEdit(false);
    const current = this.sessionFor(key);
    if (!current || this.flow.phase !== "verifying") return;
    const { write } = this.flow;
    const result = settleWrite(write, written, current, check);
    const reveal = () => {
      if (!write.composed) return;
      this.store.set((prev) => ({ ...prev, deciding: false }));
      if (result.text !== write.content) return;
      this.unseen = null;
      try {
        show?.(write.content);
      } catch {
        // Editor に入れられなかった。決める前の本文を残さず、結果の本文で作り直す。
        this.store.set((prev) => ({ ...prev, loadId: ++this.loads }));
      }
    };
    this.flow = settled(this.flow, key);

    if (result.kind === "saved") {
      const hasPending = this.hasPendingEditFor(current.path);
      // 未同期分（pendingEdit）を除く session.text が保存完了していれば、
      // 変換が取り消されて元の session.text へ戻ったときに clean へ戻せるよう更新する。
      if (!result.edited && hasPending && this.pendingEdit) this.pendingEdit.wasClean = true;
      this.stale = null;
      this.patchSession({
        text: result.text,
        revision: written,
        saveState: result.edited || hasPending ? "dirty" : "clean",
        problem: null,
      });
      reveal();
      if (result.edited) this.scheduleAutosave();
      // 控えを消すのは、確かめたうえで clean のときだけ。
      else if (!hasPending) await this.clearSaved(key.path);
      return;
    }

    // 保存済みにしない。原本は作り直さず・黙って読み直さず（読み直すと書いたばかりの本文が画面からもディスクからも
    // 消える）、Editor・本文・控えを同じ本文にそろえる。
    this.cancelAutosave();
    if (result.kind === "missing") this.patchSession({ text: result.text });
    else {
      const message = {
        shown: CONFLICT_CHANGED_MESSAGE,
        changed: WRITTEN_BACK_MESSAGE,
        unknown: UNVERIFIED_MESSAGE,
        edited: EDITED_WHILE_DECIDING_MESSAGE,
      }[result.why];
      this.store.set((prev) => ({
        ...prev,
        incoming: { revision: result.incoming },
        session: {
          ...current,
          text: result.text,
          saveState: "conflict",
          problem: result.why === "shown" && current.problem ? current.problem : { kind: "conflict", message },
        },
      }));
    }
    reveal();
    await this.queueRecovery(() => this.writeLatest(key.path));
  }

  /** 書けなかった（または書けたか分からない）。原本の今の版を知らせ、本文を控えに残す。 */
  private async publishFailure(key: FlowKey, error: NativeError, resolution?: ConflictResolution): Promise<void> {
    // watcher より先に保存時の照合で競合した場合も、バナーを出す時点の外部版を記録する。
    // 外部の版を履歴に残せなかったときは原本を書いていない。照合した B のまま競合へ戻す（ADR-038 §3）。
    const notKept = externalNotKept(error.code);
    this.flow = failWrite(this.flow, key);
    const read = error.code === "CONFLICT"
      ? await native.documentRevision(key.path).catch(() => null)
      : (notKept || resolution) && error.code !== "NOT_FOUND" ? resolution?.revision ?? null : null;
    // 読んでいるあいだに届いた通知の方が新しい。
    const revision = takeNotice(this.flow, key).notice ?? read;
    const current = this.sessionFor(key);
    if (!current) return;
    // watcher が先に競合・削除を知らせた場合はそれを保ち、即時の snapshot は省かない。
    if (current.saveState !== "conflict" && current.saveState !== "missing") {
      const problem: DocumentProblem =
        notKept
          ? { kind: "conflict", message: error.message, notKept }
          : error.code === "CONFLICT"
          ? { kind: "conflict", message: this.staleFor(current) ? STALE_CONFLICT_MESSAGE : error.message }
          : error.code === "NOT_FOUND"
            ? { kind: "missing", message: error.message }
            // 競合の解消の保存が失敗した。外部の版 B は原本に残っている。save_error にすると差分の入口が消え、
            // 再試行が B を知らない通常の保存になる。競合と B を保ち、理由を出す（PR #117 レビュー P1）。
            : resolution
              ? { kind: "conflict", message: error.message }
              : { kind: "save_error", message: error.message };

      this.cancelAutosave();
      this.store.set((prev) => ({
        ...prev,
        incoming: revision ? { revision } : null,
        session: { ...current, saveState: problem.kind, problem },
      }));
    }
    this.flow = finishWrite(this.flow, key);
    await this.queueRecovery(() => this.writeLatest(key.path));
  }

  private patchSession(patch: Partial<DocumentSession>): void {
    this.store.set((prev) =>
      prev.session ? { ...prev, session: { ...prev.session, ...patch } } : prev,
    );
  }

  /* ---------------------------------------------------------------- *
   * Rename（Title 編集もここを通る。U-006 / U-020）
   * ---------------------------------------------------------------- */

  async rename(toFilename: string): Promise<boolean> {
    const { session } = this.store.get();
    if (
      !session ||
      !(await this.flush()) ||
      !this.canLeave ||
      this.session?.path !== session.path
    ) {
      return false;
    }

    this.renaming = native.renameDocument(session.path, toFilename).then(async (result) => {
      if (this.stale && this.staleFor(session)) this.stale.path = result.path;
      this.patchSession({ path: result.path, filename: result.filename, title: result.title });
      // 復元の確認中の本文は snapshot にしか無い。新しい名前の側へ付け替える（ADR-035）。
      const current = this.session;
      if (current?.saveState === "recovered" && current.path !== session.path) {
        await this.queueRecovery(async () => {
          await this.writeSnapshot(current.path, current.text, current.revision);
          await native.clearRecoverySnapshot(session.path);
        }).catch(() => {
          // Rename は完了済み。旧名の snapshot を残し、新しい名前での書き込みを再試行する。
          this.scheduleRecovery();
        });
      }
    });
    try {
      await this.renaming;
      return true;
    } finally {
      this.renaming = null;
    }
  }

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
    const { session, incoming, loadId } = this.store.get();
    if (!session || session.path !== path) {
      this.noteOpening(path, revision);
      return;
    }
    // 同じ版に戻った通知も、再読込の開始後に届いたことが分かるようにする。
    this.lastNotification = { revision };
    const conflict = session.saveState === "conflict";
    const flow = this.flow;
    const noted = noteNotice(flow, { path, loadId }, revision, {
      current: (conflict ? incoming?.revision : session.revision) ?? null,
      stale: this.staleFor(session),
      conflict,
    });
    this.flow = noted.flow;
    if (noted.verdict === "ignore" || noted.verdict === "hold") return;
    if (noted.verdict === "recheck") {
      // 上書きした B そのものの通知が、決着のあとに届いた。遅れた重複ならディスクは書いた版のまま。
      const now = await native.documentRevision(path).catch(() => null);
      const latest = this.session;
      if (latest?.path !== path || (now && now.contentHash === latest.revision?.contentHash)) return;
      // 聞いているあいだに次の操作へ進んだ・別の版になっていたら、今の状態で照合し直す。
      const latestRevision = now ?? revision;
      if (this.flow !== flow || !sameRevision(latestRevision, revision)) {
        return this.handleExternalChange(path, latestRevision);
      }
    }
    return this.applyExternalChange(path, revision);
  }

  /** 新しい外部変更。clean なら読み直し、未保存の本文があれば競合にする。 */
  private async applyExternalChange(path: string, revision: DiskRevision): Promise<void> {
    const session = this.session;
    if (session?.path !== path) return;
    if (session.saveState === "clean" && !this.hasPendingEditFor(session.path)) {
      let reload = this.reloadFromDisk();
      this.externalReload = reload;
      await reload;
      // 読込中に次の通知が読み直しを始めたら、こちらの結果は使われない。次の結果（失敗も）を自分の結果にする。
      // 成功として返すと、次の読み直しの失敗で App が出した「古い内容の可能性」の警告を消してしまう。
      while (reload !== this.externalReload) {
        reload = this.externalReload;
        await reload;
      }
      // 読込中に編集された場合だけ競合へ。別ファイルや新しい版には触れない。
      if (
        this.session?.path !== path ||
        this.session.revision !== session.revision ||
        (this.session.saveState !== "dirty" && !this.hasPendingEditFor(path))
      )
        return;
    }

    // 競合時に未同期の変換中・確定直後テキストを取り込み、退避や上書き保存で失われないようにする。
    this.syncPendingEdit(false);
    this.cancelAutosave();
    this.store.set((prev) => ({
      ...prev,
      incoming: { revision },
      session: prev.session
        ? {
            ...prev.session,
            saveState: "conflict",
            problem: {
              kind: "conflict",
              message: "このファイルはエディタの外で変更されました。",
            },
          }
        : null,
    }));
  }

  /** まだ公開していない文書への通知を、開いている途中の open() に覚える。 */
  private noteOpening(path: string, missed: DiskRevision | "removed"): void {
    for (const pending of this.opening) if (pending.path === path) pending.missed = missed;
  }

  handleExternalDelete(path: string): void {
    const { session } = this.store.get();
    if (!session || session.path !== path) {
      this.noteOpening(path, "removed");
      return;
    }
    this.syncPendingEdit(false);
    this.cancelAutosave();
    this.patchSession({
      saveState: "missing",
      problem: {
        kind: "missing",
        message: "このファイルはエディタの外で削除されました。",
      },
    });
  }

  /**
   * conflict の解決: 自分の変更を残す。
   *
   * `expected` は比べる画面を開いたときの外部の版 B。渡したら、B 以降に通知が届いていれば何もしない（AC-T-8）。
   */
  async keepMine(expected?: DiskRevision): Promise<void> {
    this.syncPendingEdit(false);
    const { session, incoming } = this.store.get();
    if (session?.saveState !== "conflict") return;
    if (expected && incoming?.revision.contentHash !== expected.contentHash) return this.markChanged(session, null);
    const revision = await native.documentRevision(session.path);
    if (this.session !== session) return;
    // 競合を知らせたあとに届いた未通知の版には、この選択を適用しない。
    if (incoming?.revision.contentHash !== revision.contentHash) {
      this.markChanged(
        session,
        revision,
        incoming ? CONFLICT_CHANGED_MESSAGE : "ファイルの現在の内容を確認しました。もう一度選んでください。",
      );
      return;
    }
    // 古い控えで上書きする前に、ファイルの新しい版を退避する。退避できなければ上書きしない（#76）。
    if (this.staleFor(session)) {
      const kept = await this.queueRecovery(() => native.backupExternalRevision(session.path, revision))
        .then(() => true, () => false);
      if (this.session !== session) return;
      if (!kept) {
        this.patchSession({
          problem: {
            kind: "conflict",
            message: NOT_KEPT_MESSAGE,
          },
        });
        return;
      }
    }
    // 上書きの直前に、外部の版 B（= revision）を保存 command の中で履歴に必ず残す（ADR-038 §3・AC-T-6）。
    // B は照合だけに使い、原稿の基準版にはしない。残せずに競合へ戻ったとき、基準版が B だと
    // 復旧用の控えが B を元にしたことになり、再起動後に控えなしで B を上書きできてしまう。
    return this.enqueueSave({ session, revision, keepExternal: true });
  }

  /** B 以降に外で変わった。書かずに競合のまま、選び直させる（ADR-038 §3・AC-T-8）。 */
  private markChanged(
    session: DocumentSession,
    revision: DiskRevision | null,
    message = CONFLICT_CHANGED_MESSAGE,
  ): void {
    this.store.set((prev) =>
      prev.session === session
        ? {
            ...prev,
            incoming: revision ? { revision } : prev.incoming,
            session: { ...session, problem: { kind: "conflict", message } },
          }
        : prev,
    );
  }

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
    this.syncPendingEdit(false);
    if (this.session?.saveState !== "conflict") return null;
    const { path } = this.session;
    const seq = ++this.compareSeq;
    // 作り直すときは、新しい版がそろうまで前の画面を残す。
    this.store.set((prev) => ({ ...prev, compare: { seq, view: prev.compare?.view } }));
    let timer: ReturnType<typeof setTimeout> | undefined;
    let versions: ConflictCompare | null = null;
    try {
      versions = await Promise.race([
        this.readCompare(path, seq, notice),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(Object.assign(new NativeError("IO_ERROR"), { message: COMPARE_TIMEOUT_MESSAGE })), COMPARE_TIMEOUT);
        }),
      ]);
    } catch (error) {
      // 閉じたあと・次の比較を始めたあとの失敗は、もう関係が無い。
      if (this.store.get().compare?.seq === seq) throw error;
    } finally {
      clearTimeout(timer);
      if (!versions && this.store.get().compare?.seq === seq) this.closeCompare();
    }
    return versions;
  }

  private async readCompare(path: string, seq: number, notice?: string): Promise<ConflictCompare | null> {
    const keep = () => this.queueRecovery(() => this.writeLatest(path));
    await keep();
    const { content: theirs, revision } = await native.readDocument(path);
    for (let kept: string | undefined, first = true; ; first = false) {
      if (this.store.get().compare?.seq !== seq) return null;
      this.syncPendingEdit(false);
      const { session, incoming } = this.store.get();
      if (session?.path !== path || session.saveState !== "conflict") return null;
      // 通知より先にディスクが進んでいたら、見せる版を B として覚える（決定はこの版に対してだけ行う）。
      // 読んだ直後だけ。控えを書き直すあいだに届いた、より新しい版の通知は消さない。
      if (first && incoming?.revision.contentHash !== revision.contentHash) {
        this.store.set((prev) => ({ ...prev, incoming: { revision } }));
      }
      // 読む前に書いた本文とは比べない。待つあいだの定期書込が控えを替えたあと、原稿だけ元に戻っていることがある
      // （Editor を通らない編集。PR #117 の 182ac13 への独立レビュー P1）。読んだあとに書いた本文とだけ比べる。
      if (session.text === kept) {
        const versions = { path, mine: kept, theirs, revision };
        // 一致を確かめたのと同じ同期区間で見せる。
        this.store.set((prev) => ({ ...prev, compare: { seq, view: { seq, versions, notice } } }));
        return versions;
      }
      kept = await keep();
    }
  }

  /** 比べる画面を閉じる・開くのをやめる。何も決めない（両方の本文は残っている）。 */
  closeCompare(): void {
    // 閉じ済みなら知らせない（閉じたことを購読の中で受けて、もう一度閉じても止まる）。
    this.store.set((prev) => (prev.compare ? { ...prev, compare: undefined } : prev));
  }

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
    const startedLoadId = this.store.get().loadId;
    let outcome: ConflictOutcome;
    try {
      outcome = await this.runDecision(b, decision, show);
    } catch {
      // ディスクを読めない・照合できない。決めずに競合のまま（原本も本文も変えていない）。
      outcome = "unresolved";
      const latest = this.session;
      if (latest?.saveState === "conflict") {
        this.patchSession({ problem: { kind: "conflict", message: "ファイルの今の内容を確かめられないため、決めませんでした。" } });
      }
    } finally {
      // 書かずに戻ったときも、読み取り専用のまま残さない。
      if (this.store.get().deciding) this.store.set((prev) => ({ ...prev, deciding: false }));
    }
    // 決まらずに戻るなら、どの段で止まっても（C の通知・削除・照合や保存の失敗）live の控えを今の本文にする。
    // 部分決定は先に退避するので、live が空のことがある。
    const undecided = this.session;
    if (undecided && outcome !== "resolved") await this.queueRecovery(() => this.writeLatest(undecided.path));
    const { session, loadId } = this.store.get();
    const content = typeof decision === "object" ? decision.content : null;
    return {
      outcome,
      apply:
        content != null && loadId === startedLoadId && session?.text === content
          ? content
          : null,
    };
  }

  /** 同じ文書が競合のままで、外部の版が B から替わった（通知が届いた）か。 */
  private movedFrom(path: string, b: DiskRevision): boolean {
    const { session, incoming } = this.store.get();
    return session?.path === path && session.saveState === "conflict" && incoming?.revision.contentHash !== b.contentHash;
  }

  /** 今の session で選び直させる（markChanged の、参照が替わったあと版）。 */
  private markChangedLatest(revision: DiskRevision | null): void {
    const latest = this.session;
    if (latest?.saveState === "conflict") this.markChanged(latest, revision);
  }

  private async runDecision(
    b: DiskRevision,
    decision: "mine" | "theirs" | { content: string },
    show?: ShowDecided,
  ): Promise<ConflictOutcome> {
    this.syncPendingEdit(false);
    const session = this.session;
    if (session?.saveState !== "conflict") return "unresolved";
    const path = session.path;
    if (this.store.get().incoming?.revision.contentHash !== b.contentHash) {
      this.markChanged(session, null);
      return "changed";
    }
    if (decision === "mine") {
      await this.keepMine(b);
    } else if (decision === "theirs") {
      await this.reloadFromDisk(b);
    } else {
      this.store.set((prev) => ({ ...prev, deciding: true }));
      const setAside = await this.setAside(session, () => true, true).catch(() => false);
      // 退避の間に C の通知が届くと session の参照が替わる。失敗ではなく、選び直させる（PR #117 レビュー P1）。
      if (this.movedFrom(path, b)) {
        this.markChangedLatest(null);
        return "changed";
      }
      if (!setAside) {
        if (this.session === session) {
          this.patchSession({
            problem: { kind: "conflict", message: "自分の本文を退避できないため、決めませんでした。" },
          });
        }
        return "unresolved";
      }
      // 退避の書き込み中にディスクが変わっていないか、書く直前に確かめる。
      const now = await native.documentRevision(path).catch(() => null);
      if (this.movedFrom(path, b)) {
        this.markChangedLatest(null);
        return "changed";
      }
      if (this.session !== session) return "unresolved";
      if (!now || now.contentHash !== b.contentHash || this.store.get().incoming?.revision.contentHash !== b.contentHash) {
        if (now) this.markChanged(session, now);
        return now ? "changed" : "unresolved";
      }
      await this.enqueueSave({ session, revision: b, keepExternal: true, content: decision.content, show });
    }
    const after = this.store.get();
    if (after.session?.path !== path) return "unresolved";
    // 決着のあと（控えの片付けを待つあいだ）に追記があっても、競合は解けている。
    if (after.session.saveState !== "conflict" && after.session.saveState !== "missing") return "resolved";
    if (after.session.saveState === "conflict" && after.incoming?.revision.contentHash !== b.contentHash) {
      this.markChangedLatest(null);
      return "changed";
    }
    return "unresolved";
  }

  /**
   * 外部変更の読み込み失敗からの再試行（ADR-036 §2.2(B)）。
   * ディスクの現在の版を外部変更の通知として扱い直す。clean なら読み直し、
   * 失敗後に打鍵して dirty なら競合へ回し、「自分の変更を残す / ディスクから再読込」を明示的に選ばせる。
   * 未保存の本文を確認なしにディスクの内容で置き換えない（reloadFromDisk を直接呼ばない）。
   */
  async retryExternalChange(path: string): Promise<void> {
    const revision = await native.documentRevision(path);
    await this.handleExternalChange(path, revision);
  }

  /**
   * 自動再読込と明示的な競合解消の両方で、読込開始時と同じ版だけを置き換える。
   *
   * `expected` は比べる画面を開いたときの外部の版 B。読んだ版が B でなければ入れず、選び直させる（AC-T-7 / AC-T-8）。
   */
  async reloadFromDisk(expected?: DiskRevision): Promise<void> {
    const { session } = this.store.get();
    if (!session) return;
    const request = ++this.reloadRequest;
    const before = this.lastNotification;
    const doc = await native.readDocument(session.path);
    if (expected && doc.revision.contentHash !== expected.contentHash) {
      if (request === this.reloadRequest && this.session === session) this.markChanged(session, doc.revision);
      return;
    }
    // 読込・退避中に通知が来た場合、直前の競合と同じ版でも読んだ本文とは異なり得る。
    const stillCurrent = () =>
      request === this.reloadRequest &&
      this.session === session &&
      (this.lastNotification === before ||
        this.lastNotification?.revision.contentHash === doc.revision.contentHash);
    const finishReload = () => {
      if (!stillCurrent()) return false;
      this.clearTimers();
      this.pendingEdit = null;
      this.store.set({
        loadId: ++this.loads,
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
    await this.setAside(session, async (unchanged) => {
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
    if (movedTo && this.session?.path === session.path && this.session.saveState === "conflict") {
      this.markChangedLatest(movedTo);
    }
  }

  /** save_error からの再試行。 */
  async retry(): Promise<void> {
    if (this.session?.saveState !== "save_error") return;
    await this.save();
  }
}

export const documentService = new DocumentService();

export type { DiskRevision, LineEnding };
