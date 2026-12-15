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
import { NativeError } from "@/domain/document/errors";
import type {
  DiskRevision,
  DocumentProblem,
  DocumentSession,
  LineEnding,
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

export class DocumentService {
  readonly store = new Store<DocumentState>(EMPTY);

  private autosaveTimer: ReturnType<typeof setTimeout> | null = null;
  private recoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private saveChain: Promise<unknown> = Promise.resolve();
  private openRequest = 0;
  private reloadRequest = 0;
  private loads = 0;
  private renaming: Promise<void> | null = null;
  private autosave = true;

  get session(): DocumentSession | null {
    return this.store.get().session;
  }

  /* ---------------------------------------------------------------- *
   * Open / Close
   * ---------------------------------------------------------------- */

  async open(path: string): Promise<boolean> {
    const request = ++this.openRequest;
    if (!(await this.flush()) || request !== this.openRequest) return false;
    if (this.session?.path === path) return true;
    const doc = await native.readDocument(path);
    // IO の間も編集できる。最後に選んだ文書だけを、保存完了後に反映する。
    if (request !== this.openRequest || !(await this.flush())) return false;
    if (request !== this.openRequest || !this.canLeave) return false;
    this.clearTimers();
    this.store.set({
      loadId: ++this.loads,
      session: {
        path: doc.path,
        filename: doc.filename,
        title: titleOf(doc.filename),
        text: doc.content,
        hasBom: doc.hasBom,
        lineEnding: doc.lineEnding,
        revision: doc.revision,
        saveState: "clean",
        problem: null,
      },
      incoming: null,
    });
    return true;
  }

  private get canLeave(): boolean {
    return !this.renaming && (!this.session || this.session.saveState === "clean");
  }

  /** 破棄の許可は確認画面に出した版だけに適用する。 */
  async close(discard?: DocumentSession): Promise<boolean> {
    if (discard) {
      if (this.session !== discard || this.renaming || !discard.problem) return false;
    } else if (!(await this.flush()) || !this.canLeave) {
      return false;
    }
    ++this.openRequest;
    this.clearTimers();
    this.store.set(EMPTY);
    if (discard) await native.clearRecoverySnapshot(discard.path).catch(() => {});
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
    const { session } = this.store.get();
    if (!session || session.text === text) return;

    this.store.set((prev) => ({
      ...prev,
      session: prev.session
        ? {
            ...prev.session,
            text,
            // 競合・外部削除中の追記を自動でディスクへ戻さない。
            saveState:
              prev.session.saveState === "conflict" || prev.session.saveState === "missing"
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
      void this.save();
    }, AUTOSAVE_DELAY);
  }

  private scheduleRecovery(): void {
    if (this.recoveryTimer) return;
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = null;
      const { session } = this.store.get();
      if (session && session.saveState !== "clean") {
        void native.writeRecoverySnapshot(session.path, session.text).catch(() => {
          // recovery は補助機能。失敗しても本編集を止めない。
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
    // 保存中の追加入力は次の版として書く。失敗後は再試行の明示操作を待つ。
    while (!this.canLeave) {
      if (this.renaming) await this.renaming.catch(() => {});
      else if (this.session?.saveState === "saving") await this.saveChain;
      else if (this.session?.saveState === "dirty") await this.save();
      else return false;
    }
    return true;
  }

  /**
   * 保存する。
   *
   * 直列化して、autosave と Ctrl+S が同時に走らないようにする。
   */
  save(): Promise<void> {
    this.saveChain = this.saveChain.then(
      () => this.performSave(),
      () => this.performSave(),
    );
    return this.saveChain as Promise<void>;
  }

  private async performSave(): Promise<void> {
    this.cancelAutosave();
    if (this.renaming) await this.renaming.catch(() => {});

    const { session } = this.store.get();
    if (!session) return;
    if (session.saveState !== "dirty" && session.saveState !== "save_error") return;

    // 保存する内容を先に固定する。保存中の入力は次の dirty として扱う。
    const snapshot = session.text;

    this.patchSession({ saveState: "saving", problem: null });

    try {
      const revision = await native.saveDocument({
        path: session.path,
        content: snapshot,
        lineEnding: session.lineEnding,
        hasBom: session.hasBom,
        expectedRevision: session.revision,
      });

      const current = this.store.get().session;
      if (!current || current.path !== session.path) return;
      if (current.saveState === "conflict" || current.saveState === "missing") return;

      // 保存中にさらに編集されていたら dirty のまま。text は絶対に上書きしない。
      const stillDirty = current.text !== snapshot;
      this.patchSession({
        revision,
        saveState: stillDirty ? "dirty" : "clean",
        problem: null,
      });

      if (stillDirty) {
        this.scheduleAutosave();
      } else {
        void native.clearRecoverySnapshot(session.path).catch(() => {});
      }
    } catch (raw) {
      if (
        this.session?.path !== session.path ||
        this.session.saveState === "missing" ||
        this.session.saveState === "conflict"
      )
        return;
      const error = raw instanceof NativeError ? raw : new NativeError("IO_ERROR");
      const problem: DocumentProblem =
        error.code === "CONFLICT"
          ? { kind: "conflict", message: error.message }
          : error.code === "NOT_FOUND"
            ? { kind: "missing", message: error.message }
            : { kind: "save_error", message: error.message };

      this.cancelAutosave();
      this.patchSession({ saveState: problem.kind, problem });

      // 失敗しても dirty content は memory に残る（file-lifecycle.md §6）。
      const { session: current } = this.store.get();
      if (current) {
        void native.writeRecoverySnapshot(current.path, current.text).catch(() => {});
      }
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

    this.renaming = native.renameDocument(session.path, toFilename).then((result) => {
      this.patchSession({ path: result.path, filename: result.filename, title: result.title });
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
    const { session } = this.store.get();
    if (!session || session.path !== path) return;
    if (session.revision?.contentHash === revision.contentHash) return;

    if (session.saveState === "clean") {
      await this.reloadFromDisk();
      // 読込中に編集された場合だけ競合へ。別ファイルや新しい版には触れない。
      if (
        this.session?.path !== path ||
        this.session.revision !== session.revision ||
        this.session.saveState !== "dirty"
      )
        return;
    }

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

  handleExternalDelete(path: string): void {
    const { session } = this.store.get();
    if (!session || session.path !== path) return;
    this.cancelAutosave();
    this.patchSession({
      saveState: "missing",
      problem: {
        kind: "missing",
        message: "このファイルはエディタの外で削除されました。",
      },
    });
  }

  /** conflict の解決: 自分の変更を残す。 */
  async keepMine(): Promise<void> {
    const { session } = this.store.get();
    if (session?.saveState !== "conflict") return;
    const revision = await native.documentRevision(session.path);
    if (this.session !== session) return;
    this.store.set((prev) => ({
      ...prev,
      incoming: null,
      session: { ...session, revision, saveState: "dirty", problem: null },
    }));
    await this.save();
  }

  /** 自動再読込と明示的な競合解消の両方で、読込開始時と同じ版だけを置き換える。 */
  async reloadFromDisk(): Promise<void> {
    const { session } = this.store.get();
    if (!session) return;
    const request = ++this.reloadRequest;
    const doc = await native.readDocument(session.path);
    if (request !== this.reloadRequest || this.session !== session) return;
    this.clearTimers();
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
    void native.clearRecoverySnapshot(session.path).catch(() => {});
  }

  /** save_error からの再試行。 */
  async retry(): Promise<void> {
    if (this.session?.saveState !== "save_error") return;
    await this.save();
  }
}

export const documentService = new DocumentService();

export type { DiskRevision, LineEnding };
