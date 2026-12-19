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
import { Store } from "@/services/store";

/** U-008: 最終入力から 700ms。 */
export const AUTOSAVE_DELAY = 700;
/** Crash recovery 用の snapshot 間隔（U-014）。 */
const RECOVERY_INTERVAL = 4000;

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
}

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
   * Editor に 1 回の変更として入れる本文（部分的な取り込みで原本に書いた結果）。結果（outcome）に関わらず、
   * 本文がこの結果になっていれば返す（書けたあとで競合に戻ったときも、Editor・本文・控えをそろえる）。
   * 書いたあとに外部変更で読み直した（Editor を作り直した）・本文が替わったときは null。古い結果を流さない（PR #117 レビュー P0）。
   */
  apply: string | null;
}

/** B 以降に外で変わったときの見出しと banner の文言（ADR-038 §3）。 */
/** 保存のあとディスクを確かめられなかったときの banner の文言。保存済みとは扱わない。 */
export const UNVERIFIED_MESSAGE = "保存したあと、ファイルの今の内容を確かめられませんでした。差分を見て、残す内容を選んでください。";
/** 保存のあと、応答が返る前に外で書き戻されたときの banner の文言。 */
export const WRITTEN_BACK_MESSAGE = "保存したあと、ファイルが外で変更されました。差分を見て、残す内容を選んでください。";

export const CONFLICT_CHANGED_MESSAGE = "ファイルが外で再び変更されました。もう一度選んでください。";

/** 同じ版か（mtime・大きさ・本文のハッシュがすべて同じ）。 */
function sameRevision(a: DiskRevision, b: DiskRevision): boolean {
  return a.contentHash === b.contentHash && a.modifiedAt === b.modifiedAt && a.size === b.size;
}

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
  private reloadRequest = 0;
  private lastNotification: { revision: DiskRevision } | null = null;
  /** 競合の解消で外部の版 B に対して保存している間だけ持つ（ADR-038 §3）。B の重複通知を見分ける。 */
  /**
   * 競合の解消で B に対して保存している間の B。`saved` は保存 command が成功を返したあと（控えの削除待ち）。
   * 応答前は Rust が本文のハッシュで照合して書くので、同じ本文の通知は重複として捨てる。応答後は版全体（mtime 含む）で照合する（#116）。
   */
  private resolving: { path: string; revision: DiskRevision; saved: boolean } | null = null;
  /**
   * 保存 command を呼んでから応答が返るまでの文書。この間に届いた「既知の版と同じ本文・違う版」の通知は、
   * 実際の書き込みの前か後かを区別できない。捨てずに覚えておき、応答のあとでディスクと書いた版を比べる
   * （書き込みのあとに同じ本文が書き戻されていたら外部変更として扱い直す。PR #117 再レビュー P1）。
   */
  private inFlight: { path: string; deferred: DiskRevision | null } | null = null;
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
    if (scheduleSave) {
      this.scheduleAutosave();
      this.scheduleRecovery();
    }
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
   */
  private async writeLatest(path: string): Promise<void> {
    const latest = this.session;
    if (latest?.path !== path || latest.saveState === "clean") return;
    await this.writeSnapshot(path, latest.text, latest.revision).catch(() => {
      this.recoveryWarning?.(RECOVERY_WARNING);
      this.scheduleRecovery();
    });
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
   * 画面に出ていない。今見えている本文への破棄の許可を M に流用しない。決着で session が替われば捨てずに戻り、
   * 新しい本文で選び直させる（PR #117。保存の後始末も同じキューを使うので、キューに入る前に待つ）。
   */
  private async setAside(
    session: DocumentSession,
    commit: (unchanged: () => boolean) => boolean | Promise<boolean>,
  ): Promise<boolean> {
    while (this.inFlight) await this.saveChain;
    return this.queueRecovery(async () => {
      // conflict / recovered 中の IME 入力は、同期するまで session の参照が変わらない。
      const unchanged = () => {
        if (this.session !== session) return false;
        this.syncPendingEdit(true);
        return this.session === session;
      };
      if (!unchanged()) return false;
      await this.writeSnapshot(session.path, session.text, session.revision);
      if (!unchanged()) return false;
      let committed = false;
      try {
        await native.discardRecoverySnapshot(session.path);
        this.snapshotMayExist = false;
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
        void this.queueRecovery(() => native.clearRecoverySnapshot(session.path)).catch(() => {});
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
    const run = () => {
      if (backup) {
        // 退避した版を上書きできるのは、選択時の競合に対する今回の保存だけ。
        this.syncPendingEdit(false);
        if (this.session !== backup.session) return;
        this.store.set((prev) => ({
          ...prev,
          incoming: null,
          session: { ...backup.session, saveState: "dirty", problem: null },
        }));
        // 基準版は A のまま、解消中の外部の版 B を別に覚える。incoming を消したあとに届く B の重複通知を
        // A と比べて新しい変更と誤り、保存の結果（成功・記録失敗の理由）を競合で覆わないようにする。
        const resolving = { path: backup.session.path, revision: backup.revision, saved: false };
        this.resolving = resolving;
        return this.performSave(backup).finally(() => {
          if (this.resolving === resolving) this.resolving = null;
        });
      }
      return this.performSave(backup);
    };
    this.saveChain = this.saveChain.then(run, run);
    return this.saveChain as Promise<void>;
  }

  private async performSave(resolution?: ConflictResolution): Promise<void> {
    const backedUpRevision = resolution?.revision;
    this.cancelAutosave();
    if (this.renaming) await this.renaming.catch(() => {});

    const { session, loadId } = this.store.get();
    if (!session) return;
    if (session.saveState !== "dirty" && session.saveState !== "save_error") return;

    // 保存する内容を先に固定する。保存中の入力は次の dirty として扱う。
    // 比べる画面で組み立てた本文は、原本に書けてから session.text に入れる（ADR-038 §3）。
    const snapshot = resolution?.content ?? session.text;

    // 退避や競合解消で文書・保存の基準版が替わったら旧結果は使わない。
    const currentSave = () => {
      const { loadId: id, session: latest } = this.store.get();
      if (id !== loadId || latest?.path !== session.path || latest.revision !== session.revision) {
        return null;
      }
      return latest;
    };
    // 先に退避や競合解消が済んだら復活させず、未解決なら最新の追記まで残す。
    const protectLatest = () =>
      this.queueRecovery(async () => {
        const latest = currentSave();
        if (latest) await this.writeSnapshot(latest.path, latest.text, latest.revision);
      }).catch(() => {});
    this.patchSession({ saveState: "saving", problem: null });

    try {
      // 原本の置換後に停止したり削除に失敗したりしても、旧版を復元候補にしない。
      // 先行する定期書込を待ち、既存の snapshot だけを保存予定の本文に更新する。
      // この更新も削除もできなかった場合は、snapshot に残る元にした版（base）が再起動後の
      // 上書きを止める（#76。open() を参照）。
      // recovery は補助機能（file-lifecycle.md §14）。App Data 側の失敗では原本の保存を止めず、警告だけ出す。
      // 保存後の削除は通常どおり試み、snapshotMayExist は立てたままにして次の保存でも確かめる。
      await this.queueRecovery(async () => {
        if (!this.snapshotMayExist) return;
        const previous = await native.readRecoverySnapshot(session.path);
        this.snapshotMayExist = previous != null;
        if (previous && previous.content !== snapshot) {
          await this.writeSnapshot(session.path, snapshot, session.revision);
        }
      }).catch(() => {
        this.snapshotMayExist = true;
        this.recoveryWarning?.(RECOVERY_WARNING);
      });
      const ready = currentSave();
      if (!ready || ready.saveState === "missing") return;
      if (ready.saveState === "conflict") return protectLatest();
      const flight = { path: session.path, deferred: null as DiskRevision | null };
      this.inFlight = flight;
      const revision = await native.saveDocument({
        path: session.path,
        content: snapshot,
        lineEnding: session.lineEnding,
        hasBom: session.hasBom,
        // 退避できた外部版は保存時の照合だけに使い、原稿の基準版にはしない。
        expectedRevision: backedUpRevision ?? session.revision,
        ...(resolution?.keepExternal ? { keepExternal: true } : {}),
      });
      if (resolution && this.resolving?.path === session.path) this.resolving.saved = true;

      // 応答待ちに「同じ本文・違う版」の通知を覚えていたら、書き込みのあとに書き戻されたかを確かめる。
      // 確かめ終わるまで状態は saving のまま（離れられない。PR #117 再々々レビュー P1）。
      // 版を読めなければ、違っていたのと同じに扱う（確かめていないのに保存済みにしない）。
      // 確かめている間に届いた通知も覚え直し、新しく覚えたものが無くなるまで確かめる（状態を公開するまで inFlight を保つ）。
      let after: { message: string; revision: DiskRevision } | null = null;
      while (flight.deferred && !after) {
        const deferred = flight.deferred;
        flight.deferred = null;
        const now = await native.documentRevision(session.path).catch(() => null);
        if (!now) after = { message: UNVERIFIED_MESSAGE, revision: deferred };
        else if (!sameRevision(now, revision)) after = { message: WRITTEN_BACK_MESSAGE, revision: now };
      }
      if (this.inFlight === flight) this.inFlight = null;

      const current = currentSave();
      if (!current) return;

      // 保存中にさらに編集されていたら dirty のまま。text は絶対に上書きしない。
      const textChanged = current.text !== (resolution?.content != null ? session.text : snapshot);
      // 書けた結果（部分決定なら組み立てた本文）。保存中の追記があればそちらを残す。
      const writtenText = resolution?.content != null && !textChanged ? snapshot : current.text;

      // 書けたあとに原本が消えた（削除・名前の変更）。原本は作り直さず missing のまま、書いた本文を
      // 本文・控えに残す（Editor は部分決定の apply でそろう。PR #117 再々々々レビュー P1）。
      if (current.saveState === "missing") {
        if (writtenText !== current.text) this.patchSession({ text: writtenText });
        await this.queueRecovery(() => this.writeLatest(session.path));
        return;
      }

      // 書けたが、そのあと外で変わった・確かめられない・競合の通知が届いた。保存済みにせず、
      // 書いた本文（と保存中の追記）で競合にし、Editor・本文・控えを同じ本文にそろえる。黙って読み直さない
      // （読み直すと書いたばかりの本文が画面からもディスクからも消える）。
      if (after || current.saveState === "conflict") {
        const incoming = current.saveState === "conflict" ? this.store.get().incoming?.revision ?? after?.revision : after!.revision;
        this.cancelAutosave();
        this.store.set((prev) => ({
          ...prev,
          incoming: incoming ? { revision: incoming } : prev.incoming,
          session: {
            ...current,
            text: writtenText,
            saveState: "conflict",
            problem:
              current.saveState === "conflict" && current.problem
                ? current.problem
                : { kind: "conflict", message: after?.message ?? CONFLICT_CHANGED_MESSAGE },
          },
        }));
        await this.queueRecovery(() => this.writeLatest(session.path));
        return;
      }
      const hasPending = this.hasPendingEditFor(current.path);
      const stillDirty = textChanged || hasPending;
      // 未同期分（pendingEdit）を除く session.text が保存完了していれば、
      // 変換が取り消されて元の session.text へ戻ったときに clean へ戻せるよう更新する。
      if (!textChanged && hasPending && this.pendingEdit) {
        this.pendingEdit.wasClean = true;
      }
      this.stale = null;
      this.patchSession({
        revision,
        saveState: stillDirty ? "dirty" : "clean",
        problem: null,
        // 組み立てた本文を書けた。ここで初めて自分の本文を結果に替える（Editor は App が 1 回の変更として入れる）。
        ...(resolution?.content != null && !textChanged ? { text: snapshot } : {}),
      });

      if (textChanged) {
        this.scheduleAutosave();
      } else if (!stillDirty && this.session?.path === session.path && this.session.saveState === "clean") {
        // 控えを消すのは、確かめたうえで clean のときだけ。
        await this.queueRecovery(() => native.clearRecoverySnapshot(session.path)).catch(() => {});
      }
    } catch (raw) {
      if (this.inFlight?.path === session.path) this.inFlight = null;
      const error = raw instanceof NativeError ? raw : new NativeError("IO_ERROR");
      // watcher より先に保存時の照合で競合した場合も、バナーを出す時点の外部版を記録する。
      // 外部の版を履歴に残せなかったときは原本を書いていない。照合した B のまま競合へ戻す（ADR-038 §3）。
      const notKept = externalNotKept(error.code);
      const revision = error.code === "CONFLICT"
        ? await native.documentRevision(session.path).catch(() => null)
        : (notKept || resolution) && error.code !== "NOT_FOUND" ? backedUpRevision ?? null : null;
      const current = currentSave();
      if (!current || current.saveState === "missing") return;
      // watcher が先に競合を知らせた場合はその版を保ち、即時の snapshot は省かない。
      if (current.saveState !== "conflict") {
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

      await protectLatest();
    }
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
    const { session, incoming } = this.store.get();
    if (!session || session.path !== path) {
      this.noteOpening(path, revision);
      return;
    }
    // 同じ版に戻った通知も、再読込の開始後に届いたことが分かるようにする。
    this.lastNotification = { revision };
    // 同じ外部版の重複通知で、進行中の競合解消を中断しない。
    const known = session.saveState === "conflict" ? incoming?.revision : session.revision;
    const flight = this.inFlight?.path === path ? this.inFlight : null;
    if (known?.contentHash === revision.contentHash) {
      // 保存の応答待ちに届いた、同じ本文の違う版。書き込みの前か後か分からないので、応答のあとで確かめる。
      if (flight && !sameRevision(known, revision)) flight.deferred = revision;
      return;
    }
    // 競合の解消で B に対して保存している間の B の重複通知。新しい C は下で競合にする。
    // 本文だけでなく mtime・大きさまで同じ版に限る。保存の成功後（控えの削除待ち）に外で B と同じ本文が
    // 書き直された本物の変更まで捨てると、画面が古いまま残る（#116）。
    // 同じ版なら重複。本文だけ同じで版が違うとき、保存 command の応答前は書き込みの前か後か分からないので、
    // 捨てずに応答のあとでディスクと書いた版を比べる（Rust は本文のハッシュで照合するので、前なら上書きして成功する）。
    // 応答のあと（控えの削除待ち）なら本物の変更として下で扱う（#116）。
    if (this.resolving?.path === path && this.resolving.revision.contentHash === revision.contentHash) {
      if (sameRevision(this.resolving.revision, revision)) return;
      if (!this.resolving.saved) {
        if (flight) flight.deferred = revision;
        return;
      }
    }
    // 古い控えの確認中は、開いたときに読んだ原本と同じ版の通知では状態を替えない。
    if (this.staleFor(session)?.contentHash === revision.contentHash) return;

    if (session.saveState === "clean" && !this.hasPendingEditFor(session.path)) {
      await this.reloadFromDisk();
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
            message: "ファイルの今の内容を退避できないため、上書きしませんでした。",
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
   * 比べる画面を開く（ADR-038 §4）。開いた瞬間の自分の本文と、今のディスクの版 B を固定して返す。
   * 競合でなければ null。
   *
   * 開く直前の入力は、4 秒の周期を待たずに recovery snapshot へ書く（AC-T-11）。書けなくても開く
   * （比べる画面は原本も Editor も変えない。定期書込が再試行する）。
   */
  async openConflictCompare(): Promise<ConflictCompare | null> {
    this.syncPendingEdit(false);
    const opening = this.session;
    if (opening?.saveState !== "conflict") return null;
    await this.queueRecovery(() => this.writeSnapshot(opening.path, opening.text, opening.revision)).catch(() =>
      this.recoveryWarning?.(RECOVERY_WARNING),
    );
    const doc = await native.readDocument(opening.path);
    this.syncPendingEdit(false);
    const session = this.session;
    if (session?.path !== opening.path || session.saveState !== "conflict") return null;
    // 通知より先にディスクが進んでいたら、見せる版を B として覚える（決定はこの版に対してだけ行う）。
    if (this.store.get().incoming?.revision.contentHash !== doc.revision.contentHash) {
      this.store.set((prev) => ({ ...prev, incoming: { revision: doc.revision } }));
    }
    return { path: session.path, mine: session.text, theirs: doc.content, revision: doc.revision };
  }

  /**
   * 比べる画面からの決定（ADR-038 §3）。`b` は開いたときの外部の版。
   *
   * - `"mine"`: すべて自分の版。「自分の変更を残す」と同じく、B を履歴に残してから自分の本文を書く
   * - `"theirs"`: すべて外部の版。自分の本文を `discarded/` へ退避してから読み直す。読んだ版が B でなければ入れない
   * - 文字列: 部分的に取り込んだ結果。(1) 自分の本文を `discarded/` へ退避 → (2) 書く直前にディスクを B と照合
   *   → (3) 保存 command が B を履歴に残し、同じ command の中で結果を書く。成功するまで Editor の本文は変えない
   */
  async decideConflict(
    b: DiskRevision,
    decision: "mine" | "theirs" | { content: string },
  ): Promise<ConflictDecision> {
    let outcome: ConflictOutcome;
    try {
      outcome = await this.runDecision(b, decision);
    } catch {
      // ディスクを読めない・照合できない。決めずに競合のまま（原本も本文も変えていない）。
      outcome = "unresolved";
      const latest = this.session;
      if (latest?.saveState === "conflict") {
        this.patchSession({ problem: { kind: "conflict", message: "ファイルの今の内容を確かめられないため、決めませんでした。" } });
      }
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
        content != null && loadId === this.decidingLoadId && session?.text === content
          ? content
          : null,
    };
  }

  /** decideConflict を始めたときの loadId。書いたあとに読み直したら、組み立てた結果を Editor に入れない。 */
  private decidingLoadId = -1;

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

  private async runDecision(b: DiskRevision, decision: "mine" | "theirs" | { content: string }): Promise<ConflictOutcome> {
    this.syncPendingEdit(false);
    this.decidingLoadId = this.store.get().loadId;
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
      const setAside = await this.setAside(session, () => true).catch(() => false);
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
      await this.enqueueSave({ session, revision: b, keepExternal: true, content: decision.content });
    }
    const after = this.store.get();
    if (after.session?.path !== path) return "unresolved";
    if (after.session.saveState === "clean") return "resolved";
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
