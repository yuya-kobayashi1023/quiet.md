/**
 * Crash recovery（U-014 / ADR-035 / acceptance-criteria.md O）。
 *
 * 前回クラッシュしたときの snapshot は `seedRecovery` で模す。Rust 側の
 * snapshot の書き込み・退避そのものは `src-tauri/src/settings/mod.rs` のテストが見る。
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  AUTOSAVE_DELAY,
  CONFLICT_CHANGED_MESSAGE,
  DocumentService,
  RECOVERED_STALE_MESSAGE,
  STALE_CONFLICT_MESSAGE,
  type DiskRevision,
} from "./index";
import {
  externalDelete,
  externalWrite,
  recoveryState,
  resetFallback,
  seedRecovery,
  setFallbackDelay,
  setFallbackExternalKeepError,
} from "@/services/native-bridge/browser-fallback";
import * as native from "@/services/native-bridge";

/** Crash recovery の snapshot 間隔（index.ts の RECOVERY_INTERVAL）。 */
const RECOVERY_INTERVAL = 4000;
const A = "/notes/a.md";

const disk = async (path = A) => (await native.readDocument(path)).content;
const live = (path = A) => recoveryState().live.find((s) => s.path === path)?.content;
const discarded = () => recoveryState().discarded.map((s) => s.content);

describe("Crash recovery", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    setFallbackDelay(0);
    resetFallback();
    vi.useFakeTimers();
  });

  it("AC-O-1: 残っていた snapshot を開くと本文に入れ、選ぶまでディスクを書き換えない", async () => {
    seedRecovery(A, "# A\n\n書きかけ");
    const service = new DocumentService();
    await service.open(A);

    expect(service.session).toMatchObject({
      text: "# A\n\n書きかけ",
      saveState: "recovered",
      problem: { kind: "recovered" },
    });

    // 確認中に書き足しても autosave しない。snapshot には残る。
    service.edit("# A\n\n書きかけの続き");
    await vi.advanceTimersByTimeAsync(RECOVERY_INTERVAL);
    await service.flush();
    expect(await disk()).toBe("# A\n");
    expect(service.session?.saveState).toBe("recovered");
    expect(live()).toBe("# A\n\n書きかけの続き");
  });

  it("AC-O-1 AC-O-2: 復元を選ぶと dirty になって保存し、保存のあとは snapshot が残らない", async () => {
    seedRecovery(A, "# A\n\n書きかけ");
    const service = new DocumentService();
    await service.open(A);

    service.acceptRecovered();
    expect(service.session?.saveState).toBe("dirty");
    expect(service.session?.problem).toBeNull();
    // 保存が済むまでは snapshot を消さない（ここで落ちても次に開けば出る）。
    expect(live()).toBe("# A\n\n書きかけ");

    await vi.advanceTimersByTimeAsync(AUTOSAVE_DELAY);
    expect(await disk()).toBe("# A\n\n書きかけ");
    expect(service.session?.saveState).toBe("clean");
    expect(live()).toBeUndefined();
  });

  it("AC-O-2: 正常に保存したら、それまでに書いた snapshot を消す", async () => {
    const service = new DocumentService();
    await service.open(A);
    service.setAutosave(false);
    service.edit("# A\n\n未保存");
    await vi.advanceTimersByTimeAsync(RECOVERY_INTERVAL);
    expect(live()).toBe("# A\n\n未保存");

    await service.save();
    await vi.advanceTimersByTimeAsync(0);
    expect(await disk()).toBe("# A\n\n未保存");
    expect(live()).toBeUndefined();
    expect(recoveryState().discarded).toEqual([]);
  });

  it.each(["削除失敗", "削除前に停止"])(
    "AC-O-2: 旧版の snapshot で再起動後の Ctrl+S が保存済みの新版を上書きしない（%s）",
    async (phase) => {
      const service = new DocumentService();
      await service.open(A);
      service.setAutosave(false);
      service.edit("旧版 A");
      await vi.advanceTimersByTimeAsync(RECOVERY_INTERVAL);
      expect(live()).toBe("旧版 A");
      service.edit("新版 B");

      if (phase === "削除失敗") {
        // Rust の clear_recovery は remove_file の失敗を呼び出し元へ返さない。
        vi.spyOn(native, "clearRecoverySnapshot").mockResolvedValueOnce(undefined);
        await service.save();
      } else {
        // 原本を置き換えた直後、保存の応答が JS に届く前の状態で再起動する。
        const save = native.saveDocument;
        vi.spyOn(native, "saveDocument").mockImplementationOnce(async (input) => {
          await save(input);
          return new Promise<never>(() => {});
        });
        void service.save();
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(await disk()).toBe("新版 B");
      const next = new DocumentService();
      await next.open(A);
      await next.save();
      expect(await disk()).toBe("新版 B");
      expect(next.session).toMatchObject({ text: "新版 B", saveState: "clean" });
      expect(live()).toBeUndefined();
    },
  );

  it.each(["IO_ERROR", "NOT_FOUND"] as const)(
    "AC-O-2: 旧版の snapshot を更新できなくても原本への保存は止めず、警告だけ出す（%s）",
    async (code) => {
      const service = new DocumentService();
      const warnings: string[] = [];
      service.onRecoveryWarning((message) => warnings.push(message));
      await service.open(A);
      service.setAutosave(false);
      service.edit("旧版 A");
      await vi.advanceTimersByTimeAsync(RECOVERY_INTERVAL);
      expect(live()).toBe("旧版 A");
      service.edit("新版 B");
      // recovery は補助機能。App Data 側の失敗で原本の保存を save_error / missing にしない。
      vi.spyOn(native, "writeRecoverySnapshot").mockRejectedValue(new native.NativeError(code));
      await service.save();
      expect(await disk()).toBe("新版 B");
      expect(service.session).toMatchObject({ text: "新版 B", saveState: "clean", problem: null });
      // 保存後の削除は通常どおり行う。旧版が残らなければ次回も復元しない。
      expect(live()).toBeUndefined();
      expect(warnings).toHaveLength(1);
    },
  );

  it.each(["削除失敗", "削除前に停止"])(
    "AC-O-2: 旧版の snapshot を更新できず%sしても、再起動後の Ctrl+S で保存済みの新版を上書きしない",
    async (phase) => {
      const service = new DocumentService();
      const warnings: string[] = [];
      service.onRecoveryWarning((message) => warnings.push(message));
      await service.open(A);
      service.setAutosave(false);
      service.edit("旧版 A");
      await vi.advanceTimersByTimeAsync(RECOVERY_INTERVAL);
      expect(live()).toBe("旧版 A");
      service.edit("新版 B");

      // 保存前の更新は失敗し（警告だけ出して保存は続ける）、保存後の削除も控えを消せない。
      vi.spyOn(native, "writeRecoverySnapshot").mockRejectedValueOnce(
        new native.NativeError("IO_ERROR"),
      );
      if (phase === "削除失敗") {
        vi.spyOn(native, "clearRecoverySnapshot").mockResolvedValueOnce(undefined);
        await service.save();
        expect(service.session).toMatchObject({ text: "新版 B", saveState: "clean" });
      } else {
        const save = native.saveDocument;
        vi.spyOn(native, "saveDocument").mockImplementationOnce(async (input) => {
          await save(input);
          return new Promise<never>(() => {});
        });
        void service.save();
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(warnings).toHaveLength(1);
      vi.restoreAllMocks();
      expect(await disk()).toBe("新版 B");
      expect(live()).toBe("旧版 A");

      const next = new DocumentService();
      await next.open(A);
      // 控えは保存済みの版より前の版を元にしている。見せるが、選ぶまでファイルには書かない。
      expect(next.session).toMatchObject({ text: "旧版 A", saveState: "recovered" });
      await next.save();
      expect(await disk()).toBe("新版 B");
      expect(next.session).toMatchObject({ text: "旧版 A", saveState: "conflict" });
      expect(live()).toBe("旧版 A");

      // ディスクの版を選べば、旧版は消さずに退避する。
      await next.reloadFromDisk();
      expect(next.session).toMatchObject({ text: "新版 B", saveState: "clean" });
      expect(await disk()).toBe("新版 B");
      expect(live()).toBeUndefined();
      expect(discarded()).toEqual(["旧版 A"]);
    },
  );

  /** #76 の複合障害のあと再起動し、旧版 A の控えを開いた状態（原本は新版 B）。 */
  const reopenWithStaleSnapshot = async () => {
    const service = new DocumentService();
    await service.open(A);
    service.setAutosave(false);
    service.edit("旧版 A");
    await vi.advanceTimersByTimeAsync(RECOVERY_INTERVAL);
    service.edit("新版 B");
    vi.spyOn(native, "writeRecoverySnapshot").mockRejectedValueOnce(
      new native.NativeError("IO_ERROR"),
    );
    vi.spyOn(native, "clearRecoverySnapshot").mockResolvedValueOnce(undefined);
    await service.save();
    vi.restoreAllMocks();
    const next = new DocumentService();
    await next.open(A);
    expect(next.session).toMatchObject({
      text: "旧版 A",
      saveState: "recovered",
      problem: { message: RECOVERED_STALE_MESSAGE },
    });
    return next;
  };

  it("AC-O-1: 古い控えの Ctrl+S は古い控えだと分かる競合にし、「自分の変更を残す」は新版を退避してから上書きする", async () => {
    const next = await reopenWithStaleSnapshot();
    await next.save();
    expect(next.session).toMatchObject({
      saveState: "conflict",
      problem: { kind: "conflict", message: STALE_CONFLICT_MESSAGE },
    });

    await next.keepMine();
    expect(await disk()).toBe("旧版 A");
    expect(next.session).toMatchObject({ text: "旧版 A", saveState: "clean" });
    // 上書きした新版は消さずに退避してある。
    expect(discarded()).toEqual(["新版 B"]);
    expect(live()).toBeUndefined();
  });

  /** 落ちている間に原本が変わった。未保存の A は控えが唯一の原稿。 */
  const recoverDraft = async (legacy = false) => {
    seedRecovery(A, "未保存の A", legacy ? undefined : await native.documentRevision(A));
    await vi.advanceTimersByTimeAsync(1000);
    externalWrite(A, "外部版 B");
    const service = new DocumentService();
    await service.open(A);
    expect(service.session?.problem?.message).toBe(RECOVERED_STALE_MESSAGE);
    return service;
  };

  it.each(["現形式", "v0.1.9"])(
    "AC-O-1: 古い控えで「自分の変更を残す」を選んでも、退避失敗後の再起動と Ctrl+S で原本を失わない（%s）",
    async (format) => {
      const service = await recoverDraft(format === "v0.1.9");
      const base = service.session!.revision;
      await service.save();
      vi.spyOn(native, "backupExternalRevision").mockRejectedValueOnce(new native.NativeError("IO_ERROR"));
      await service.keepMine();
      expect(service.session).toMatchObject({ text: "未保存の A", saveState: "conflict" });
      expect(await disk()).toBe("外部版 B");
      expect(live()).toBe("未保存の A");

      const next = new DocumentService();
      await next.open(A);
      await next.save();
      expect(await disk()).toBe("外部版 B");
      expect(next.session).toMatchObject({ text: "未保存の A", saveState: "conflict", revision: base });
      expect(recoveryState().live[0]?.base).toEqual(base);
      expect(discarded()).toEqual([]);
    },
  );

  it("AC-O-1 AC-K-3: 退避後に再競合したら再選択した外部版も退避する", async () => {
    const service = await recoverDraft();
    const base = service.session!.revision;
    await service.save();
    const save = native.saveDocument;
    vi.spyOn(native, "saveDocument").mockImplementationOnce((input) => {
      externalWrite(A, "外部版 C");
      return save(input);
    });
    await service.keepMine();
    expect(service.session?.saveState).toBe("conflict");
    expect(await disk()).toBe("外部版 C");
    expect(discarded()).toEqual(["外部版 B"]);
    const remaining = recoveryState().live[0];
    await service.keepMine();
    expect(await disk()).toBe("未保存の A");
    expect(discarded()).toEqual(["外部版 B", "外部版 C"]);
    expect(remaining).toMatchObject({ content: "未保存の A", base });
    expect(live()).toBeUndefined();
  });

  it("AC-O-1: 外部版の退避中に停止しても原稿と基準版を復元できる", async () => {
    const service = await recoverDraft();
    const base = service.session!.revision;
    await service.save();
    const pending = vi.spyOn(native, "backupExternalRevision").mockImplementationOnce(
      () => new Promise<never>(() => {}),
    );
    void service.keepMine();
    await vi.advanceTimersByTimeAsync(0);
    expect(pending).toHaveBeenCalledOnce();

    const next = new DocumentService();
    await next.open(A);
    expect(next.session).toMatchObject({ text: "未保存の A", saveState: "recovered", revision: base });
    expect(recoveryState().live[0]).toMatchObject({ content: "未保存の A", base });
    expect(await disk()).toBe("外部版 B");
  });

  it("AC-O-1: 退避後に控えの更新と原本保存の両方が失敗しても原稿を失わない", async () => {
    const service = await recoverDraft();
    const base = service.session!.revision;
    await service.save();
    const write = native.writeRecoverySnapshot;
    vi.spyOn(native, "writeRecoverySnapshot").mockImplementation(async (path, text, revision) => {
      if (text === "未保存の A") throw new native.NativeError("IO_ERROR");
      await write(path, text, revision);
    });
    vi.spyOn(native, "saveDocument").mockRejectedValueOnce(new native.NativeError("IO_ERROR"));
    await service.keepMine();
    expect(discarded()).toEqual(["外部版 B"]);
    expect(await disk()).toBe("外部版 B");
    vi.restoreAllMocks();
    const next = new DocumentService();
    await next.open(A);
    expect(next.session).toMatchObject({ text: "未保存の A", saveState: "recovered", revision: base });
  });

  it("AC-O-1: 古い控えの確認中に改名しても新パスの外部版を退避する", async () => {
    const service = await recoverDraft();
    const base = service.session!.revision;
    expect(await service.rename("renamed.md")).toBe(true);
    const path = "/notes/renamed.md";
    expect(recoveryState().live).toMatchObject([{ path, content: "未保存の A", base }]);
    await service.save();
    expect(service.session?.saveState).toBe("conflict");
    await service.keepMine();
    expect(await disk(path)).toBe("未保存の A");
    expect(recoveryState().discarded).toMatchObject([{ path, content: "外部版 B" }]);
    expect(live(path)).toBeUndefined();
  });

  it("AC-O-1: 古い控えの確認中に、開いたときと同じ版の通知が来ても競合にしない", async () => {
    const next = await reopenWithStaleSnapshot();
    await next.handleExternalChange(A, await native.documentRevision(A));
    expect(next.session).toMatchObject({ text: "旧版 A", saveState: "recovered" });
  });

  it("AC-O-1: 版情報の無い v0.1.9 の控えでも、控えより後に原本が保存されていれば Ctrl+S で上書きしない", async () => {
    seedRecovery(A, "旧版 A");
    await vi.advanceTimersByTimeAsync(1000);
    externalWrite(A, "新版 B");
    const service = new DocumentService();
    await service.open(A);
    expect(service.session).toMatchObject({
      text: "旧版 A",
      saveState: "recovered",
      problem: { message: RECOVERED_STALE_MESSAGE },
    });
    await service.save();
    expect(await disk()).toBe("新版 B");
    expect(service.session?.saveState).toBe("conflict");
    expect(live()).toBe("旧版 A");
  });

  it("AC-O-1: 元にした版から原本が変わっていなければ、再起動後の Ctrl+S で未保存の本文を保存する", async () => {
    const service = new DocumentService();
    await service.open(A);
    service.setAutosave(false);
    service.edit("未保存の A");
    await vi.advanceTimersByTimeAsync(RECOVERY_INTERVAL);
    expect(recoveryState().live[0]?.base?.contentHash).toBe(
      (await native.documentRevision(A)).contentHash,
    );

    // 保存せずに落ちた。
    const next = new DocumentService();
    await next.open(A);
    expect(next.session).toMatchObject({ text: "未保存の A", saveState: "recovered" });
    await next.save();
    expect(await disk()).toBe("未保存の A");
    expect(next.session?.saveState).toBe("clean");
    expect(live()).toBeUndefined();
  });

  it("AC-O-1: 落ちている間に外で原本が変わったら、復元した本文の Ctrl+S は競合にして外の版を上書きしない", async () => {
    const service = new DocumentService();
    await service.open(A);
    service.setAutosave(false);
    service.edit("未保存の A");
    await vi.advanceTimersByTimeAsync(RECOVERY_INTERVAL);
    externalWrite(A, "外部版");

    const next = new DocumentService();
    await next.open(A);
    expect(next.session).toMatchObject({ text: "未保存の A", saveState: "recovered" });
    await next.save();
    expect(await disk()).toBe("外部版");
    expect(next.session?.saveState).toBe("conflict");
    expect(live()).toBe("未保存の A");

    // 「ファイルの内容に戻す」→「元に戻す」をしても、元にした版は失わない。
    const reopened = new DocumentService();
    await reopened.open(A);
    const text = await reopened.discardRecovered();
    expect(await reopened.undoDiscardRecovered(A, text!)).toBe(true);
    await reopened.save();
    expect(await disk()).toBe("外部版");
    expect(reopened.session?.saveState).toBe("conflict");
  });

  it("AC-O-1: 保存前の snapshot 確認中に競合したら最新の追記を即時に残す", async () => {
    seedRecovery(A, "旧版 A");
    const service = new DocumentService();
    await service.open(A);
    service.edit("新版 B");
    const read = native.readRecoverySnapshot;
    vi.spyOn(native, "readRecoverySnapshot").mockImplementationOnce(async (path) => {
      externalWrite(path, "外部版");
      await service.handleExternalChange(path, await native.documentRevision(path));
      service.edit("競合中の追記");
      return read(path);
    });
    const save = vi.spyOn(native, "saveDocument");
    await service.save();
    expect(save).not.toHaveBeenCalled();
    expect(service.session?.saveState).toBe("conflict");
    expect(await disk()).toBe("外部版");
    expect(live()).toBe("競合中の追記");
  });

  it("AC-O-1: 復元の確認中に Ctrl+S を押したら、復元した本文で続けて保存する", async () => {
    seedRecovery(A, "書きかけ");
    const service = new DocumentService();
    await service.open(A);

    await service.save();

    expect(await disk()).toBe("書きかけ");
    expect(service.session?.saveState).toBe("clean");
    expect(live()).toBeUndefined();
  });

  it("AC-O-1: ファイルの内容に戻しても本文は消さずに退避し、取り消せる", async () => {
    seedRecovery(A, "書きかけ");
    const service = new DocumentService();
    await service.open(A);
    service.edit("書きかけ＋確認中の入力");

    const text = await service.discardRecovered();

    expect(text).toBe("書きかけ＋確認中の入力");
    expect(service.session).toMatchObject({ text: "# A\n", saveState: "clean", problem: null });
    expect(await disk()).toBe("# A\n");
    expect(live()).toBeUndefined();
    // 確認中の入力まで含めて退避する。
    expect(discarded()).toEqual(["書きかけ＋確認中の入力"]);

    expect(await service.undoDiscardRecovered(A, text!)).toBe(true);
    expect(service.session).toMatchObject({ text: "書きかけ＋確認中の入力", saveState: "recovered" });
    expect(live()).toBe("書きかけ＋確認中の入力");
    expect(await disk()).toBe("# A\n");
  });

  it("AC-O-1: 選ばずに別の文書へ移っても、確認中の入力ごと snapshot に残り、次に開くとまた出る", async () => {
    seedRecovery(A, "書きかけ");
    const service = new DocumentService();
    await service.open(A);
    service.edit("書きかけ＋追記");

    expect(await service.open("/notes/b.md")).toBe(true);
    expect(await disk()).toBe("# A\n");
    expect(live()).toBe("書きかけ＋追記");

    await service.open(A);
    expect(service.session).toMatchObject({ text: "書きかけ＋追記", saveState: "recovered" });
  });

  it("AC-O-1: 選ばずに閉じても終了確認を出さずに閉じ、snapshot は残す", async () => {
    seedRecovery(A, "書きかけ");
    const service = new DocumentService();
    await service.open(A);
    service.edit("書きかけ＋追記");

    expect(await service.close()).toBe(true);
    expect(service.session).toBeNull();
    expect(live()).toBe("書きかけ＋追記");
    expect(await disk()).toBe("# A\n");
  });

  it("AC-O-1: 復元確認中の終了時に snapshot 書込中の IME 入力を失わない", async () => {
    seedRecovery(A, "書きかけ");
    const service = new DocumentService();
    await service.open(A);
    const write = native.writeRecoverySnapshot;
    vi.spyOn(native, "writeRecoverySnapshot").mockImplementationOnce(async (path, text, base) => {
      service.markPendingEdit(path, service.store.get().loadId, () => "書きかけ＋変換中");
      await write(path, text, base);
    });
    expect(await service.close()).toBe(false);
    expect(await service.close()).toBe(true);
    expect(live()).toBe("書きかけ＋変換中");
  });

  it("AC-O-1: 退避中の終了要求を捨てずに退避後に閉じ、破棄後の復元候補を再作成しない", async () => {
    seedRecovery(A, "書きかけ");
    const service = new DocumentService();
    await service.open(A);
    let closing!: Promise<boolean>;
    const discard = native.discardRecoverySnapshot;
    vi.spyOn(native, "discardRecoverySnapshot").mockImplementationOnce(async (path) => {
      closing = service.close();
      await vi.advanceTimersByTimeAsync(0);
      await discard(path);
    });
    expect(await service.discardRecovered()).toBe("書きかけ");
    // 退避の完了を待って終了を続ける。もう一度閉じる操作を求めない。
    expect(await closing).toBe(true);
    expect(service.session).toBeNull();
    expect(await disk()).toBe("# A\n");
    expect(discarded()).toEqual(["書きかけ"]);
    expect(live()).toBeUndefined();
  });

  it("AC-O-1: snapshot を残せないときは文書を離れない", async () => {
    seedRecovery(A, "書きかけ");
    const service = new DocumentService();
    await service.open(A);
    vi.spyOn(native, "writeRecoverySnapshot").mockRejectedValueOnce(
      new native.NativeError("PERMISSION_DENIED"),
    );

    expect(await service.open("/notes/b.md")).toBe(false);
    expect(service.session).toMatchObject({ path: A, text: "書きかけ", saveState: "recovered" });
  });

  it("AC-O-1: snapshot がディスクと同じなら何も出さずに片付ける", async () => {
    seedRecovery(A, "# A\n");
    const service = new DocumentService();
    await service.open(A);

    expect(service.session).toMatchObject({ saveState: "clean", problem: null });
    expect(live()).toBeUndefined();
  });

  it("AC-O-1: 確認中に Rename したら snapshot を新しい名前へ付け替える", async () => {
    seedRecovery(A, "書きかけ");
    const service = new DocumentService();
    await service.open(A);

    expect(await service.rename("renamed.md")).toBe(true);

    expect(service.session).toMatchObject({ text: "書きかけ", saveState: "recovered" });
    expect(live()).toBeUndefined();
    expect(live(service.session!.path)).toBe("書きかけ");
  });

  it("AC-O-1: 確認中に外部変更が来たら競合にし、再読込を選んでも本文は退避する", async () => {
    seedRecovery(A, "書きかけ");
    const service = new DocumentService();
    await service.open(A);
    externalWrite(A, "# A\n\n外で書いた");
    await service.handleExternalChange(A, await native.documentRevision(A));
    expect(service.session).toMatchObject({ text: "書きかけ", saveState: "conflict" });

    await service.reloadFromDisk();

    expect(service.session?.text).toBe("# A\n\n外で書いた");
    expect(live()).toBeUndefined();
    expect(discarded()).toEqual(["書きかけ"]);
  });

  it("AC-O-1 AC-K-3: 同じ外部版の重複通知で退避中の再読込を中断しない", async () => {
    seedRecovery(A, "未保存の本文");
    const service = new DocumentService();
    await service.open(A);
    externalWrite(A, "外部版");
    const revision = await native.documentRevision(A);
    await service.handleExternalChange(A, revision);
    const discard = native.discardRecoverySnapshot;
    vi.spyOn(native, "discardRecoverySnapshot").mockImplementationOnce(async (path) => {
      await discard(path);
      await service.handleExternalChange(A, { ...revision });
    });
    await service.reloadFromDisk();
    expect(discarded()).toEqual(["未保存の本文"]);
    expect(service.session).toMatchObject({ text: "外部版", saveState: "clean" });
    expect(await disk()).toBe("外部版");
  });

  it.each(["読込", "退避"])("AC-K-4: 通知済みの版へ戻ったら途中の版を clean にしない（%s中）", async (phase) => {
    seedRecovery(A, "未保存の本文");
    const service = new DocumentService();
    await service.open(A);
    externalWrite(A, "外部版1");
    const first = await native.documentRevision(A);
    await service.handleExternalChange(A, first);
    externalWrite(A, "外部版2");
    const revert = async () => {
      externalWrite(A, "外部版1");
      await service.handleExternalChange(A, first);
    };
    if (phase === "読込") {
      const read = native.readDocument;
      vi.spyOn(native, "readDocument").mockImplementationOnce(async (path) => {
        const doc = await read(path);
        await revert();
        return doc;
      });
    } else {
      const discard = native.discardRecoverySnapshot;
      vi.spyOn(native, "discardRecoverySnapshot").mockImplementationOnce(async (path) => {
        await discard(path);
        await revert();
      });
    }
    await service.reloadFromDisk();
    expect(service.session).toMatchObject({ text: "未保存の本文", saveState: "conflict" });
    expect(await disk()).toBe("外部版1");
    expect(phase === "読込" ? live() : discarded()[0]).toBe("未保存の本文");
    await service.reloadFromDisk();
    expect(service.session).toMatchObject({ text: "外部版1", saveState: "clean" });
  });

  it("AC-O-1: 保存競合の版照会中に通知が来ても最新の追記を即時に残す", async () => {
    seedRecovery(A, "復元前の版");
    const service = new DocumentService();
    await service.open(A);
    service.edit("保存直前の追記");
    externalWrite(A, "外部版1");
    const first = await native.documentRevision(A);
    vi.spyOn(native, "documentRevision").mockImplementationOnce(async () => {
      externalWrite(A, "外部版2");
      await service.handleExternalChange(A, await native.documentRevision(A));
      service.edit("照会中の追記");
      return first;
    });
    await service.save();
    expect(service.session).toMatchObject({ text: "照会中の追記", saveState: "conflict" });
    expect(service.store.get().incoming?.revision).toEqual(await native.documentRevision(A));
    expect(await disk()).toBe("外部版2");
    // 4 秒の timer を進めず、失敗した保存が完了した時点を調べる。
    expect(live()).toBe("照会中の追記");
  });

  it("AC-O-1: 保存競合の版照会が退避中に終わってもキューから破棄済みの本文を復活させない", async () => {
    seedRecovery(A, "復元前の版");
    const service = new DocumentService();
    await service.open(A);
    service.edit("保存直前の追記");
    externalWrite(A, "外部版");
    const revision = await native.documentRevision(A);
    vi.spyOn(native, "documentRevision").mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return revision;
    });
    const discard = native.discardRecoverySnapshot;
    vi.spyOn(native, "discardRecoverySnapshot").mockImplementationOnce(async (path) => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      await discard(path);
    });
    const saving = service.save();
    await vi.advanceTimersByTimeAsync(0);
    await service.handleExternalChange(A, revision);
    const reloading = service.reloadFromDisk();
    await vi.advanceTimersByTimeAsync(40);
    await Promise.all([saving, reloading]);
    expect(service.session).toMatchObject({ text: "外部版", saveState: "clean" });
    expect(live()).toBeUndefined();
    expect(discarded()).toEqual(["保存直前の追記"]);
  });

  it("AC-O-1: 保存競合の版照会中に自分の変更を残したら古い競合を復活させない", async () => {
    seedRecovery(A, "未保存の本文");
    const service = new DocumentService();
    await service.open(A);
    externalWrite(A, "外部版");
    const revision = await native.documentRevision(A);
    vi.spyOn(native, "documentRevision").mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return revision;
    });
    const saving = service.save();
    await vi.advanceTimersByTimeAsync(0);
    await service.handleExternalChange(A, revision);
    const keeping = service.keepMine();
    await vi.advanceTimersByTimeAsync(20);
    await Promise.all([saving, keeping]);
    expect(service.session?.saveState).toBe("clean");
    expect(await disk()).toBe("未保存の本文");
    expect(live()).toBeUndefined();
  });

  it("AC-O-1 AC-K-3: 競合の版を確認中に再読込されたら古い競合を復活させない", async () => {
    seedRecovery(A, "未保存の本文");
    const service = new DocumentService();
    await service.open(A);
    externalWrite(A, "外部版");
    const revision = await native.documentRevision(A);
    vi.spyOn(native, "documentRevision").mockImplementationOnce(async () => {
      await service.handleExternalChange(A, revision);
      await service.reloadFromDisk();
      return revision;
    });
    await service.save();
    expect(service.session).toMatchObject({ text: "外部版", saveState: "clean" });
    expect(live()).toBeUndefined();
    expect(discarded()).toEqual(["未保存の本文"]);
  });

  it.each(["watcher", "save", "unknown"])("AC-O-1 AC-K-3: 復元中の競合後に未通知の外部版を上書きしない（%s）", async (source) => {
    seedRecovery(A, "未保存の本文");
    const service = new DocumentService();
    await service.open(A);
    externalWrite(A, "外部版1");
    if (source === "watcher") {
      await service.handleExternalChange(A, await native.documentRevision(A));
    } else {
      // watcher より先に Ctrl+S の版照合で競合した場合。
      if (source === "unknown") {
        vi.spyOn(native, "documentRevision").mockRejectedValueOnce(new native.NativeError("IO_ERROR"));
      }
      await service.save();
    }
    expect(service.session?.saveState).toBe("conflict");

    // 競合の表示から「自分の変更を残す」までに、同じサイズの別の版が届く。
    externalWrite(A, "外部版2");
    await service.keepMine();
    await vi.advanceTimersByTimeAsync(RECOVERY_INTERVAL);
    expect(await disk()).toBe("外部版2");
    expect(live()).toBe("未保存の本文");
    expect(service.session).toMatchObject({ text: "未保存の本文", saveState: "conflict" });

    // 新たに判明した版に対して明示的に選び直すと保存できる。
    await service.keepMine();
    expect(await disk()).toBe("未保存の本文");
    expect(live()).toBeUndefined();
  });

  it("AC-O-1: Rename 先に書けなければ元の snapshot を消さない", async () => {
    seedRecovery(A, "書きかけ");
    const service = new DocumentService();
    await service.open(A);
    vi.spyOn(native, "writeRecoverySnapshot").mockRejectedValueOnce(
      new native.NativeError("PERMISSION_DENIED"),
    );
    await service.rename("renamed.md");
    expect(live()).toBe("書きかけ");
    expect(service.session?.saveState).toBe("recovered");
    expect(await disk(service.session!.path)).toBe("# A\n");
  });

  it("AC-O-1: 退避に失敗したら復元中の本文を残し、再試行できる", async () => {
    seedRecovery(A, "書きかけ");
    const service = new DocumentService();
    await service.open(A);
    service.edit("追記");
    vi.spyOn(native, "discardRecoverySnapshot").mockRejectedValueOnce(
      new native.NativeError("PERMISSION_DENIED"),
    );
    await expect(service.discardRecovered()).rejects.toThrow();
    expect(service.session).toMatchObject({ text: "追記", saveState: "recovered" });
    expect(live()).toBe("追記");
    expect(await service.discardRecovered()).toBe("追記");
    expect(discarded()).toEqual(["追記"]);
    expect(await disk()).toBe("# A\n");
  });

  it("AC-O-1: 退避中の追記をディスクの版で置き換えない", async () => {
    seedRecovery(A, "書きかけ");
    const service = new DocumentService();
    await service.open(A);
    const discard = native.discardRecoverySnapshot;
    vi.spyOn(native, "discardRecoverySnapshot").mockImplementationOnce(async (path) => {
      service.edit("退避中に追記");
      await discard(path);
    });
    expect(await service.discardRecovered()).toBeNull();
    await vi.advanceTimersByTimeAsync(RECOVERY_INTERVAL);
    expect(service.session?.saveState).toBe("recovered");
    expect(await disk()).toBe("# A\n");
    expect(live()).toBe("退避中に追記");
  });

  it.each(["追記", "IME 入力"])(
    "AC-O-1: 退避の直後に%sが見つかって中止したら、定期書込を待たずに snapshot へ残す",
    async (kind) => {
      seedRecovery(A, "書きかけ");
      const service = new DocumentService();
      await service.open(A);
      const discard = native.discardRecoverySnapshot;
      vi.spyOn(native, "discardRecoverySnapshot").mockImplementationOnce(async (path) => {
        if (kind === "追記") service.edit("退避中に追記");
        else service.markPendingEdit(path, service.store.get().loadId, () => "退避中に追記");
        await discard(path);
      });
      expect(await service.discardRecovered()).toBeNull();
      // 定期書込（4 秒）を進めずに確かめる。ここで落ちても次に開けば出る。
      expect(live()).toBe("退避中に追記");
      expect(service.session).toMatchObject({ text: "退避中に追記", saveState: "recovered" });
      expect(await disk()).toBe("# A\n");
    },
  );

  it("AC-O-2: 保存前に始まった snapshot の書き込みが遅れても保存後に復活しない", async () => {
    const service = new DocumentService();
    await service.open(A);
    service.setAutosave(false);
    const write = native.writeRecoverySnapshot;
    vi.spyOn(native, "writeRecoverySnapshot").mockImplementationOnce(async (path, text, base) => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      await write(path, text, base);
    });
    service.edit("旧版");
    await vi.advanceTimersByTimeAsync(RECOVERY_INTERVAL);
    service.edit("新版");
    const save = service.save();
    await vi.advanceTimersByTimeAsync(50);
    await save;
    expect(await disk()).toBe("新版");
    expect(live()).toBeUndefined();
  });

  /** 保存時の版照会を保留し、先に watcher から競合を通知して終了確認まで進める。 */
  async function closeDuringLookup() {
    seedRecovery(A, "古い下書き");
    const service = new DocumentService();
    await service.open(A);
    service.edit("最後の追記");
    externalWrite(A, "外部版");
    const revision = await native.documentRevision(A);
    let finishLookup!: () => void;
    const lookup = new Promise<void>((resolve) => { finishLookup = resolve; });
    const query = vi.spyOn(native, "documentRevision").mockImplementationOnce(async () => {
      await lookup;
      return revision;
    });
    const saving = service.save();
    await vi.advanceTimersByTimeAsync(0);
    expect(query).toHaveBeenCalledOnce();
    await service.handleExternalChange(A, revision);
    expect(await service.close()).toBe(false);
    return { service, saving, finishLookup };
  }

  it.each(["退避前", "退避中", "終了後"])(
    "AC-J-8 AC-O-1: 破棄して閉じた本文を再オープンで復元しない（版照会完了は%s）",
    async (phase) => {
      const { service, saving, finishLookup } = await closeDuringLookup();
      if (phase === "退避前") {
        finishLookup();
        await saving;
        expect(live()).toBe("最後の追記");
      } else if (phase === "退避中") {
        const discard = native.discardRecoverySnapshot;
        vi.spyOn(native, "discardRecoverySnapshot").mockImplementationOnce(async (path) => {
          finishLookup();
          // 即時の書込が退避の後ろに並んでから、退避を完了させる。
          await vi.advanceTimersByTimeAsync(0);
          await discard(path);
        });
      }
      expect(await service.close(service.session!)).toBe(true);
      expect(service.session).toBeNull();
      if (phase === "終了後") finishLookup();
      await saving;
      expect(await disk()).toBe("外部版");
      expect(discarded()).toEqual(["最後の追記"]);
      expect(live()).toBeUndefined();
      const next = new DocumentService();
      await next.open(A);
      expect(next.session).toMatchObject({ text: "外部版", saveState: "clean" });
    },
  );

  it.each(["終了", "再読込"])("AC-J-8 AC-O-1: 退避中に始まった IME 入力を失わない（%s）", async (action) => {
    const { service, saving, finishLookup } = await closeDuringLookup();
    finishLookup();
    await saving;
    const discard = native.discardRecoverySnapshot;
    vi.spyOn(native, "discardRecoverySnapshot").mockImplementationOnce(async (path) => {
      service.markPendingEdit(path, service.store.get().loadId, () => "変換中の入力");
      await discard(path);
    });
    if (action === "終了") expect(await service.close(service.session!)).toBe(false);
    else await service.reloadFromDisk();
    await service.flush();
    expect(service.session).toMatchObject({ text: "変換中の入力", saveState: "conflict" });
    expect(await disk()).toBe("外部版");
  });

  it("AC-J-8 AC-O-1: 破棄して閉じる退避中に定期書込が発火しても復元候補に戻さない", async () => {
    const { service, saving, finishLookup } = await closeDuringLookup();
    finishLookup();
    await saving;
    const discard = native.discardRecoverySnapshot;
    vi.spyOn(native, "discardRecoverySnapshot").mockImplementationOnce(async (path) => {
      await vi.advanceTimersByTimeAsync(RECOVERY_INTERVAL);
      await discard(path);
    });
    expect(await service.close(service.session!)).toBe(true);
    await service.open(A);
    expect(service.session).toMatchObject({ text: "外部版", saveState: "clean" });
    expect(live()).toBeUndefined();
    expect(discarded()).toEqual(["最後の追記"]);
  });

  it.each(["退避失敗", "取消", "退避中の追記"])(
    "AC-J-8 AC-O-1: 終了しなかったときは版照会完了後も最新の復元候補を残す（%s）",
    async (reason) => {
      const { service, saving, finishLookup } = await closeDuringLookup();
      if (reason === "取消") {
        finishLookup();
      } else {
        const discard = native.discardRecoverySnapshot;
        vi.spyOn(native, "discardRecoverySnapshot").mockImplementationOnce(async (path) => {
          finishLookup();
          await vi.advanceTimersByTimeAsync(0);
          if (reason === "退避失敗") throw new native.NativeError("IO_ERROR");
          service.edit("確認後の入力");
          await discard(path);
        });
        expect(await service.close(service.session!)).toBe(false);
      }
      await saving;
      const text = reason === "退避中の追記" ? "確認後の入力" : "最後の追記";
      expect(service.session).toMatchObject({ text, saveState: "conflict" });
      expect(live()).toBe(text);
      expect(await disk()).toBe("外部版");
    },
  );

  it("AC-O-1: 保存失敗後の破棄で最新の本文を残せなければ閉じない", async () => {
    const service = new DocumentService();
    await service.open(A);
    service.edit("最新の本文");
    vi.spyOn(native, "saveDocument").mockRejectedValueOnce(new native.NativeError("IO_ERROR"));
    vi.spyOn(native, "writeRecoverySnapshot").mockRejectedValue(new native.NativeError("IO_ERROR"));
    await service.save();
    const failed = service.session!;
    expect(await service.close(failed)).toBe(false);
    expect(service.session).toBe(failed);
  });

  it("保存に失敗した文書を破棄して閉じても、snapshot は消さずに退避する", async () => {
    const service = new DocumentService();
    await service.open(A);
    service.edit("失いたくない");
    vi.spyOn(native, "saveDocument").mockRejectedValueOnce(
      new native.NativeError("PERMISSION_DENIED"),
    );
    await service.save();
    const failed = service.session!;
    expect(failed.saveState).toBe("save_error");

    expect(await service.close(failed)).toBe(true);
    expect(live()).toBeUndefined();
    expect(discarded()).toEqual(["失いたくない"]);
  });
});

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("ADR-041: 外部版退避中の再競合・削除優先・統一 deleteEpoch の固定順序検証（#104）", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    setFallbackDelay(0);
    setFallbackExternalKeepError(null);
    resetFallback();
    vi.useFakeTimers();
  });

  /** 古い控え（stale）の競合状態（基準版 A、ディスク B、画面 M）を作る。 */
  async function openStaleConflict(mine = "原稿 M", externalB = "外部版 B") {
    const base = await native.documentRevision(A);
    seedRecovery(A, mine, base);
    vi.setSystemTime(Date.now() + 1000);
    externalWrite(A, externalB);
    const revB = await native.documentRevision(A);
    const service = new DocumentService();
    await service.open(A);
    service.acceptRecovered();
    await service.save();
    expect(service.session?.saveState).toBe("conflict");
    expect(service.store.get().incoming?.revision.contentHash).toBe(revB.contentHash);
    return { service, base, revB };
  }

  it("行 #25・#33〜#35: 退避中に B → C へ変わり backupExternalRevision が CONFLICT なら、最新 C を incoming へ反映し decideConflict は changed を返す", async () => {
    const { service, base, revB } = await openStaleConflict();
    const saveSpy = vi.spyOn(native, "saveDocument");
    const realBackup = native.backupExternalRevision;
    vi.spyOn(native, "backupExternalRevision").mockImplementationOnce(async (path, expected) => {
      vi.setSystemTime(Date.now() + 1000);
      externalWrite(A, "外部版 C");
      return realBackup(path, expected);
    });

    const decided = await service.decideConflict(revB, "mine");
    const revC = await native.documentRevision(A);

    expect(decided).toEqual({ outcome: "changed", apply: null });
    expect(saveSpy).not.toHaveBeenCalled();
    expect(await disk()).toBe("外部版 C");
    expect(service.session).toMatchObject({
      text: "原稿 M",
      saveState: "conflict",
      revision: base,
      problem: { kind: "conflict", message: CONFLICT_CHANGED_MESSAGE },
    });
    expect(service.store.get().incoming?.revision.contentHash).toBe(revC.contentHash);
    expect(live()).toBe("原稿 M");
  });

  it("行 #25・#35: 退避 CONFLICT 後にディスクが B へ巻き戻っても、自動保存せず選び直させる", async () => {
    const { service } = await openStaleConflict();
    const saveSpy = vi.spyOn(native, "saveDocument");
    vi.spyOn(native, "backupExternalRevision").mockRejectedValueOnce(new native.NativeError("CONFLICT"));

    const outcome = await service.keepMine();

    expect(outcome).toBe("changed");
    expect(saveSpy).not.toHaveBeenCalled();
    expect(service.session).toMatchObject({
      text: "原稿 M",
      saveState: "conflict",
      problem: { kind: "conflict", message: CONFLICT_CHANGED_MESSAGE },
    });
    expect(await disk()).toBe("外部版 B");
  });

  it("行 #21・#30・#41: keepMine の二重押下は同一スナップショットで合流し、rechecking 中の後続押下は C を上書きせず即時失効する", async () => {
    const { service } = await openStaleConflict();
    const backupGate = deferred<void>();
    const realBackup = native.backupExternalRevision;
    const backupSpy = vi.spyOn(native, "backupExternalRevision").mockImplementationOnce(async (path, expected) => {
      await backupGate.promise;
      return realBackup(path, expected);
    });
    const saveSpy = vi.spyOn(native, "saveDocument");

    const first = service.keepMine();
    const second = service.keepMine();
    await vi.advanceTimersByTimeAsync(0);
    // 退避中の二重押下も同一スナップショットなら合流する。
    const third = service.keepMine();
    expect(second).toBe(first);
    expect(third).toBe(first);

    // 退避が CONFLICT になり rechecking へ入った直後の押下は即時失効し、C を上書きしない。
    const recheckGate = deferred<DiskRevision>();
    const realRev = native.documentRevision;
    vi.spyOn(native, "documentRevision").mockImplementationOnce(() => recheckGate.promise);
    vi.setSystemTime(Date.now() + 1000);
    externalWrite(A, "外部版 C");
    backupGate.resolve();
    await vi.advanceTimersByTimeAsync(0);

    const duringRecheck = await service.keepMine();
    expect(duringRecheck).toBe("unresolved");

    const revC = await realRev(A);
    recheckGate.resolve(revC);
    expect(await first).toBe("changed");
    expect(backupSpy).toHaveBeenCalledTimes(1);
    expect(saveSpy).not.toHaveBeenCalled();
    expect(await disk()).toBe("外部版 C");
    expect(service.store.get().incoming?.revision.contentHash).toBe(revC.contentHash);
  });

  it("行 #24・#34・#42: preparing 中の B' → 遅延 B は mismatch で送信を止め、backing_up 中の純粋な重複 B 通知は有界再照合後に保存へ進む", async () => {
    // (1) backing_up 中の純粋な重複 B 通知は 1 回の再照合で B 一致を確認して保存へ進む（行 #24）。
    {
      const { service, revB } = await openStaleConflict();
      const realBackup = native.backupExternalRevision;
      vi.spyOn(native, "backupExternalRevision").mockImplementationOnce(async (path, expected) => {
        await service.handleExternalChange(A, revB);
        return realBackup(path, expected);
      });
      expect(await service.keepMine()).toBe("resolved");
      expect(await disk()).toBe("原稿 M");
      expect(service.session?.saveState).toBe("clean");
    }

    // (2) preparing 中に B' 通知→遅延 B 通知が届くと、mismatch により sendWrite を止め rechecking で D に収束する（行 #34・#42）。
    resetFallback();
    const { service, revB } = await openStaleConflict();
    const saveSpy = vi.spyOn(native, "saveDocument");
    const realReadSnap = native.readRecoverySnapshot;
    vi.spyOn(native, "readRecoverySnapshot").mockImplementationOnce(async (path) => {
      vi.setSystemTime(Date.now() + 1000);
      externalWrite(A, "外部版 C");
      const revC = await native.documentRevision(A);
      await service.handleExternalChange(A, revC);
      await service.handleExternalChange(A, revB);
      vi.setSystemTime(Date.now() + 1000);
      externalWrite(A, "外部版 D");
      return realReadSnap(path);
    });

    expect(await service.keepMine()).toBe("changed");
    const revD = await native.documentRevision(A);
    expect(saveSpy).not.toHaveBeenCalled();
    expect(await disk()).toBe("外部版 D");
    expect(service.session?.saveState).toBe("conflict");
    expect(service.store.get().incoming?.revision.contentHash).toBe(revD.contentHash);
  });

  it("行 #27・#28: 退避先 NOT_FOUND（原本 B 実在）は conflict / NOT_KEPT_MESSAGE、原本 NOT_FOUND は missing に分離する", async () => {
    // 退避先のみ NOT_FOUND（原本 B は残っている）
    {
      const { service, revB } = await openStaleConflict();
      vi.spyOn(native, "backupExternalRevision").mockRejectedValueOnce(new native.NativeError("NOT_FOUND"));
      expect(await service.keepMine()).toBe("unresolved");
      expect(service.session).toMatchObject({
        saveState: "conflict",
        problem: { kind: "conflict", message: "ファイルの今の内容を退避できないため、上書きしませんでした。" },
      });
      expect(service.store.get().incoming?.revision.contentHash).toBe(revB.contentHash);
    }

    // 原本そのものが削除された NOT_FOUND
    resetFallback();
    const { service } = await openStaleConflict();
    vi.spyOn(native, "backupExternalRevision").mockImplementationOnce(async () => {
      externalDelete(A);
      throw new native.NativeError("NOT_FOUND");
    });
    expect(await service.keepMine()).toBe("unresolved");
    expect(service.session).toMatchObject({
      text: "原稿 M",
      saveState: "missing",
      problem: { kind: "missing" },
    });
    expect(service.store.get().incoming).toBeNull();
  });

  it("行 #12（issuecomment-8064413512）: idle (missing) で遅延 C の照会①が NOT_FOUND を読み応答前に E の Created で照会②が開始されても、新世代で再照会し安定 E を確認・再削除なら欠落を保つ", async () => {
    // (a) 安定した再作成 E: 追加通知が来なくても新世代の再照会で E を確認して conflict(E) に移る。
    {
      const service = new DocumentService();
      await service.open(A);
      service.setAutosave(false);
      service.edit("未保存 M");
      vi.setSystemTime(Date.now() + 1000);
      externalWrite(A, "遅延 C");
      const revC = await native.documentRevision(A);
      externalDelete(A);
      service.handleExternalDelete(A);
      expect(service.session?.saveState).toBe("missing");

      const probe1 = deferred<DiskRevision>();
      const probe2 = deferred<DiskRevision>();
      const realRev = native.documentRevision;
      const revSpy = vi
        .spyOn(native, "documentRevision")
        .mockImplementationOnce(() => probe1.promise)
        .mockImplementationOnce(() => probe2.promise);

      // ① 遅延 C 通知による照会開始（ディスク欠落中に発行）
      const p1 = service.handleExternalChange(A, revC);
      await vi.advanceTimersByTimeAsync(0);

      // 応答前に実再作成 E と Created 単独通知 → ② 照会開始
      vi.setSystemTime(Date.now() + 1000);
      externalWrite(A, "再作成 E");
      const revE = await realRev(A);
      const p2 = service.handleExternalCreate(A);
      await vi.advanceTimersByTimeAsync(0);

      // ① が NOT_FOUND で返り deleteEpoch が進む（② の開始世代は失効）→ 候補保持により新世代で再照会③して E を確認
      probe1.reject(new native.NativeError("NOT_FOUND"));
      probe2.resolve(revE);
      await Promise.all([p1, p2]);

      expect(revSpy.mock.calls.length).toBeGreaterThanOrEqual(3);
      expect(service.session).toMatchObject({ text: "未保存 M", saveState: "conflict" });
      expect(service.store.get().incoming?.revision.contentHash).toBe(revE.contentHash);
      expect(await disk()).toBe("再作成 E");
    }

    // (b) 途中で再削除された場合: missing / incoming = null を保ち、E へ巻き戻らない。
    resetFallback();
    vi.restoreAllMocks();
    {
      const service = new DocumentService();
      await service.open(A);
      service.setAutosave(false);
      service.edit("未保存 M");
      vi.setSystemTime(Date.now() + 1000);
      externalWrite(A, "遅延 C");
      const revC = await native.documentRevision(A);
      externalDelete(A);
      service.handleExternalDelete(A);

      const probe1 = deferred<DiskRevision>();
      const probe2 = deferred<DiskRevision>();
      const realRev = native.documentRevision;
      vi.spyOn(native, "documentRevision")
        .mockImplementationOnce(() => probe1.promise)
        .mockImplementationOnce(() => probe2.promise);

      const p1 = service.handleExternalChange(A, revC);
      await vi.advanceTimersByTimeAsync(0);

      vi.setSystemTime(Date.now() + 1000);
      externalWrite(A, "再作成 E");
      const revE = await realRev(A);
      const p2 = service.handleExternalCreate(A);
      await vi.advanceTimersByTimeAsync(0);

      // 応答前に E が再削除される（実削除 + Removed 通知）
      externalDelete(A);
      service.handleExternalDelete(A);
      probe1.reject(new native.NativeError("NOT_FOUND"));
      probe2.resolve(revE);
      await Promise.all([p1, p2]);

      expect(service.session).toMatchObject({ text: "未保存 M", saveState: "missing" });
      expect(service.store.get().incoming).toBeNull();
    }
  });

  it("行 #50（issuecomment-8064413512）: settled → idle をまたぐ遅延通知照会①の NOT_FOUND と Created 照会②の重なりでも、安定 E を確認し再削除なら欠落を保つ", async () => {
    for (const redelete of [false, true]) {
      resetFallback();
      vi.restoreAllMocks();
      const service = new DocumentService();
      await service.open(A);
      service.setAutosave(false);
      service.edit("原稿 M");
      vi.setSystemTime(Date.now() + 1000);
      externalWrite(A, "外部版 B");
      const revB = await native.documentRevision(A);
      await service.handleExternalChange(A, revB);

      // settled（clearRecoverySnapshot 待ち）で止める
      const clearGate = deferred<void>();
      const realClear = native.clearRecoverySnapshot;
      vi.spyOn(native, "clearRecoverySnapshot").mockImplementationOnce(async (path) => {
        await clearGate.promise;
        return realClear(path);
      });
      const keepPromise = service.keepMine();
      await vi.advanceTimersByTimeAsync(0);
      // 決着済み（settled）の状態で遅延 B 通知が届き、recheck ①が開始される。
      const probe1 = deferred<DiskRevision>();
      const probe2 = deferred<DiskRevision>();
      const realRev = native.documentRevision;
      vi.spyOn(native, "documentRevision")
        .mockImplementationOnce(() => probe1.promise)
        .mockImplementationOnce(() => probe2.promise);

      const p1 = service.handleExternalChange(A, revB);
      await vi.advanceTimersByTimeAsync(0);

      // settled → idle へ完了させる
      clearGate.resolve();
      expect(await keepPromise).toBe("resolved");

      // ①の応答前に実再作成 E の Created で②を開始
      vi.setSystemTime(Date.now() + 1000);
      externalWrite(A, "再作成 E");
      const revE = await realRev(A);
      const p2 = service.handleExternalCreate(A);
      await vi.advanceTimersByTimeAsync(0);

      if (redelete) {
        externalDelete(A);
        service.handleExternalDelete(A);
      }
      probe1.reject(new native.NativeError("NOT_FOUND"));
      probe2.resolve(revE);
      await Promise.all([p1, p2]);

      if (redelete) {
        expect(service.session?.saveState).toBe("missing");
        expect(service.store.get().incoming).toBeNull();
      } else {
        expect(service.session?.saveState).toBe("conflict");
        expect(service.store.get().incoming?.revision.contentHash).toBe(revE.contentHash);
      }
    }
  });

  it("行 #5〜#7: readCompare は NOT_FOUND で過去通知 B へフォールバックせず missing にして閉じ、B' は sameRevision で incoming を同期してループしない", async () => {
    // (a) readCompare の NOT_FOUND で missing 確定・比較終了
    {
      const { service } = await openStaleConflict();
      externalDelete(A);
      const compared = await service.openConflictCompare();
      expect(compared).toBeNull();
      expect(service.session).toMatchObject({ text: "原稿 M", saveState: "missing" });
      expect(service.store.get().incoming).toBeNull();
      expect(service.store.get().compare).toBeUndefined();
    }

    // (b) 同一内容・更新時刻違い B' を初回比較で開くと incoming が B' へ同期され、続く decideConflict(B', "mine") が成功する
    resetFallback();
    {
      const { service } = await openStaleConflict();
      vi.setSystemTime(Date.now() + 2000);
      externalWrite(A, "外部版 B");
      const revBPrime = await native.documentRevision(A);
      const compared = await service.openConflictCompare();
      expect(compared?.revision.modifiedAt).toBe(revBPrime.modifiedAt);
      expect(service.store.get().incoming?.revision.modifiedAt).toBe(revBPrime.modifiedAt);

      const decided = await service.decideConflict(compared!.revision, "mine");
      expect(decided).toEqual({ outcome: "resolved", apply: null });
      expect(await disk()).toBe("原稿 M");
      expect(service.session?.saveState).toBe("clean");
    }
  });

  it("行 #3・#26・#43・#46: 送信前 IME 追記のみは上書きせず中断し、外部削除・再競合は追記より優先する", async () => {
    // (a) backing_up 中の IME 追記のみ（外部変更なし）→ 原本を書かず conflict のまま M' を保持
    {
      const { service } = await openStaleConflict();
      const saveSpy = vi.spyOn(native, "saveDocument");
      const realBackup = native.backupExternalRevision;
      vi.spyOn(native, "backupExternalRevision").mockImplementationOnce(async (path, expected) => {
        service.markPendingEdit(A, service.store.get().loadId, () => "原稿 M+IME");
        return realBackup(path, expected);
      });
      expect(await service.keepMine()).toBe("unresolved");
      expect(saveSpy).not.toHaveBeenCalled();
      expect(service.session).toMatchObject({ text: "原稿 M+IME", saveState: "conflict" });
      expect(live()).toBe("原稿 M+IME");
      expect(await disk()).toBe("外部版 B");
    }

    // (b) backing_up 中に IME 追記と外部削除が重なる → 削除が優先し missing / M' を保持
    resetFallback();
    vi.restoreAllMocks();
    {
      const { service } = await openStaleConflict();
      const saveSpy = vi.spyOn(native, "saveDocument");
      vi.spyOn(native, "backupExternalRevision").mockImplementationOnce(async () => {
        service.markPendingEdit(A, service.store.get().loadId, () => "原稿 M+IME");
        externalDelete(A);
        service.handleExternalDelete(A);
        throw new native.NativeError("NOT_FOUND");
      });
      expect(await service.keepMine()).toBe("unresolved");
      expect(saveSpy).not.toHaveBeenCalled();
      expect(service.session).toMatchObject({ text: "原稿 M+IME", saveState: "missing" });
      expect(service.store.get().incoming).toBeNull();
      expect(live()).toBe("原稿 M+IME");
    }

    // (c) writing → failed で EXTERNAL_NOT_KEPT かつ通知なしは notKept を保ち、削除先着なら missing が優先する（行 #46）
    resetFallback();
    vi.restoreAllMocks();
    {
      const { service } = await openStaleConflict();
      setFallbackExternalKeepError("EXTERNAL_NOT_KEPT");
      expect(await service.keepMine()).toBe("unresolved");
      expect(service.session).toMatchObject({
        saveState: "conflict",
        problem: { kind: "conflict", notKept: "failed" },
      });

      const realSave = native.saveDocument;
      vi.spyOn(native, "saveDocument").mockImplementationOnce(async (input) => {
        externalDelete(A);
        service.handleExternalDelete(A);
        return realSave(input);
      });
      expect(await service.keepMine()).toBe("unresolved");
      expect(service.session).toMatchObject({ saveState: "missing", problem: { kind: "missing" } });
      expect(service.store.get().incoming).toBeNull();
    }
  });
});
