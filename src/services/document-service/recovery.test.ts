/**
 * Crash recovery（U-014 / ADR-035 / acceptance-criteria.md O）。
 *
 * 前回クラッシュしたときの snapshot は `seedRecovery` で模す。Rust 側の
 * snapshot の書き込み・退避そのものは `src-tauri/src/settings/mod.rs` のテストが見る。
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  AUTOSAVE_DELAY,
  DocumentService,
  RECOVERED_STALE_MESSAGE,
  STALE_CONFLICT_MESSAGE,
} from "./index";
import {
  externalWrite,
  recoveryState,
  resetFallback,
  seedFallbackDiscardedRecord,
  seedHistory,
  seedRecovery,
  setFallbackDelay,
  setFallbackDiscardedRelocateError,
  setFallbackDiscardedRelocateMode,
} from "@/services/native-bridge/browser-fallback";
import * as native from "@/services/native-bridge";
import { listHistory, readHistoryVersion } from "@/services/native-bridge/history";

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

  it("AC-S-13 AC-T-7: Rename 後も recovery/discarded の退避本文と変更履歴が新パスの一覧から取り出せる", async () => {
    const B = "/notes/b.md";
    const service = new DocumentService();
    await service.open(A);
    service.setAutosave(false);
    service.edit("DRAFT_M_BEFORE_RELOAD");
    await vi.advanceTimersByTimeAsync(RECOVERY_INTERVAL);

    // 外部変更で競合を起こし、「ディスクから再読込」で原稿 M を recovery/discarded へ退避する。
    externalWrite(A, "# External\n");
    await service.save();
    expect(service.session?.saveState).toBe("conflict");
    await service.reloadFromDisk();
    expect(service.session?.saveState).toBe("clean");

    seedHistory(A, { at: Date.now() - 1000, trigger: "save", content: "# Saved A\n" });
    await native.setAsideBody(B, "OTHER_NOTE_STASH", null);

    const before = await listHistory(A);
    expect(before.entries.some((e) => e.trigger === "discarded")).toBe(true);

    expect(await service.rename("renamed-history.md")).toBe(true);
    const renamed = "/notes/renamed-history.md";
    expect(service.session?.path).toBe(renamed);

    const after = await listHistory(renamed);
    const discardedEntry = after.entries.find((e) => e.trigger === "discarded");
    expect(discardedEntry).toBeDefined();
    expect((await readHistoryVersion(renamed, discardedEntry!.id)).content).toBe(
      "DRAFT_M_BEFORE_RELOAD",
    );
    const savedEntry = after.entries.find((e) => e.trigger === "save");
    expect(savedEntry).toBeDefined();
    expect((await readHistoryVersion(renamed, savedEntry!.id)).content).toBe("# Saved A\n");

    // 旧パス側には残らず、他文書の退避には触れない。
    expect((await listHistory(A)).entries).toEqual([]);
    const other = await listHistory(B);
    expect(other.entries).toHaveLength(1);
    expect((await readHistoryVersion(B, other.entries[0]!.id)).content).toBe("OTHER_NOTE_STASH");
  });

  it("AC-S-13 AC-T-7: Rename 先に既存の退避本文があっても上書きせず両方残る", async () => {
    const renamed = "/notes/renamed-collision.md";
    await native.setAsideBody(renamed, "PREVIOUS_STASH_AT_TARGET", null);
    await native.setAsideBody(A, "MOVED_STASH_FROM_A", null);

    const service = new DocumentService();
    await service.open(A);
    expect(await service.rename("renamed-collision.md")).toBe(true);

    const after = await listHistory(renamed);
    const bodies = await Promise.all(
      after.entries.map((e) => readHistoryVersion(renamed, e.id).then((v) => v.content)),
    );
    expect(bodies.sort()).toEqual(["MOVED_STASH_FROM_A", "PREVIOUS_STASH_AT_TARGET"]);
    expect((await listHistory(A)).entries).toEqual([]);
  });

  it("AC-S-13 AC-O-1: Rename で退避本文の付け替えに失敗しても旧退避を消さずに残す", async () => {
    await native.setAsideBody(A, "DO_NOT_DELETE_ON_FAIL", null);
    setFallbackDiscardedRelocateError(true);

    const service = new DocumentService();
    await service.open(A);
    expect(await service.rename("renamed-fail.md")).toBe(true);
    expect(service.session?.path).toBe("/notes/renamed-fail.md");

    // 付け替えに失敗しても旧パス側の退避本文は消さずに残る。
    const oldEntries = await listHistory(A);
    expect(oldEntries.entries).toHaveLength(1);
    expect((await readHistoryVersion(A, oldEntries.entries[0]!.id)).content).toBe(
      "DO_NOT_DELETE_ON_FAIL",
    );
    expect(recoveryState().discarded).toMatchObject([
      { path: A, content: "DO_NOT_DELETE_ON_FAIL" },
    ]);
  });

  it("AC-S-13 AC-T-7: 旧退避の削除に失敗した後に追加退避しても重複を枠に数えず別文書の退避本文を消さない", async () => {
    const B = "/notes/b.md";
    vi.setSystemTime(new Date(1000));
    for (let i = 1; i <= 48; i += 1) {
      vi.setSystemTime(new Date(i * 1000));
      await native.setAsideBody(B, `OTHER_BODY_${i}`, null);
    }
    vi.setSystemTime(new Date(49_000));
    await native.setAsideBody(A, "STASH_M_AT_49", null);

    setFallbackDiscardedRelocateMode("delete-fail");
    const service = new DocumentService();
    await service.open(A);
    expect(await service.rename("renamed-del-fail.md")).toBe(true);
    const renamed = "/notes/renamed-del-fail.md";

    setFallbackDiscardedRelocateMode("ok");
    vi.setSystemTime(new Date(50_000));
    await native.setAsideBody(renamed, "NEW_STASH_50", null);

    const otherList = await listHistory(B);
    expect(otherList.entries).toHaveLength(48);
    const otherBodies = await Promise.all(
      otherList.entries.map((e) => readHistoryVersion(B, e.id).then((v) => v.content)),
    );
    for (let i = 1; i <= 48; i += 1) {
      expect(otherBodies).toContain(`OTHER_BODY_${i}`);
    }

    const renamedList = await listHistory(renamed);
    const renamedBodies = (
      await Promise.all(
        renamedList.entries.map((e) => readHistoryVersion(renamed, e.id).then((v) => v.content)),
      )
    ).sort();
    expect(renamedBodies).toEqual(["NEW_STASH_50", "STASH_M_AT_49"]);

    // 別々の退避は同時刻・同一本文でも統合されない。
    vi.setSystemTime(new Date(60_000));
    await native.setAsideBody(renamed, "SAME_TS_BODY", null);
    await native.setAsideBody(renamed, "SAME_TS_BODY", null);
    const afterSameTs = await listHistory(renamed);
    const sameTsBodies = (
      await Promise.all(
        afterSameTs.entries.map((e) => readHistoryVersion(renamed, e.id).then((v) => v.content)),
      )
    ).filter((c) => c === "SAME_TS_BODY");
    expect(sameTsBodies).toHaveLength(2);
  });

  it("AC-S-13 AC-T-7: 旧退避の削除失敗後に逆向き・順向きに再 Rename しても退避本文が重複増殖しない", async () => {
    const target = "/notes/target-case.md";
    vi.setSystemTime(new Date(1000));
    await native.setAsideBody(target, "B_AT_TARGET", null);
    await native.setAsideBody(A, "M_FROM_A", null);

    setFallbackDiscardedRelocateMode("delete-fail");
    const service = new DocumentService();
    await service.open(A);
    expect(await service.rename("target-case.md")).toBe(true);

    setFallbackDiscardedRelocateMode("ok");
    expect(await service.rename("a.md")).toBe(true);
    expect(await service.rename("target-case.md")).toBe(true);

    const after = await listHistory(target);
    const bodies = (
      await Promise.all(
        after.entries.map((e) => readHistoryVersion(target, e.id).then((v) => v.content)),
      )
    ).sort();
    expect(bodies).toEqual(["B_AT_TARGET", "M_FROM_A"]);
    expect((await listHistory(A)).entries).toEqual([]);
  });

  it("AC-S-13 AC-O-1: 退避の読取に失敗したときは部分移行せず旧パス側に全件を残す", async () => {
    await native.setAsideBody(A, "M1_LOCKED", null);
    await native.setAsideBody(A, "M2_READABLE", null);

    setFallbackDiscardedRelocateMode("read-fail");
    const service = new DocumentService();
    await service.open(A);
    expect(await service.rename("renamed-read-fail.md")).toBe(true);
    const renamed = "/notes/renamed-read-fail.md";

    // 物理レコードは部分移行も削除もせず旧パス側に全件を残す一方、
    // 改名系譜により論理所属は renamed へ追随し、旧名 A の再利用時に混入させない。
    expect(
      recoveryState()
        .discarded.map((d) => ({ path: d.path, content: d.content }))
        .sort((x, y) => x.content.localeCompare(y.content)),
    ).toEqual([
      { path: A, content: "M1_LOCKED" },
      { path: A, content: "M2_READABLE" },
    ]);
    expect((await listHistory(A)).entries).toEqual([]);
    const movedList = await listHistory(renamed);
    const movedBodies = (
      await Promise.all(
        movedList.entries.map((e) => readHistoryVersion(renamed, e.id).then((v) => v.content)),
      )
    ).sort();
    expect(movedBodies).toEqual(["M1_LOCKED", "M2_READABLE"]);
  });

  it("AC-S-13 AC-T-7: 一覧取得と読出しの間に別文書を Rename しても退避履歴 ID が別の本文を返さない", async () => {
    const B = "/notes/b.md";
    vi.setSystemTime(new Date(1000));
    await native.setAsideBody(A, "M_DOC_A", null);
    vi.setSystemTime(new Date(2000));
    await native.setAsideBody(B, "X_DOC_B", null);
    vi.setSystemTime(new Date(3000));
    await native.setAsideBody(B, "Y_DOC_B", null);

    const beforeB = await listHistory(B);
    expect(beforeB.entries).toHaveLength(2);
    const xEntry = beforeB.entries.find((e) => e.at === 2000);
    const yEntry = beforeB.entries.find((e) => e.at === 3000);
    expect(xEntry).toBeDefined();
    expect(yEntry).toBeDefined();
    expect((await readHistoryVersion(B, xEntry!.id)).content).toBe("X_DOC_B");
    expect((await readHistoryVersion(B, yEntry!.id)).content).toBe("Y_DOC_B");

    // 別文書 A を Rename しても、取得済み履歴 ID で B の X / Y が取り違えられない。
    const service = new DocumentService();
    await service.open(A);
    expect(await service.rename("a-renamed.md")).toBe(true);

    expect((await readHistoryVersion(B, xEntry!.id)).content).toBe("X_DOC_B");
    expect((await readHistoryVersion(B, yEntry!.id)).content).toBe("Y_DOC_B");
  });

  it("AC-S-13 AC-T-7: 旧ファイル名の再利用（a→b, c→a）後の退避と掃除でも別退避を誤削除しない", async () => {
    const C = "/notes/c.md";
    const service = new DocumentService();
    externalWrite(C, "# C\n");
    vi.setSystemTime(new Date(49_000));
    await native.setAsideBody(A, "STASH_M_AT_A", null);
    await native.setAsideBody(C, "STASH_X_AT_C", null);

    // a.md -> b-relocated.md, c.md -> a.md の順で旧ファイル名を再利用する。
    await service.open(A);
    expect(await service.rename("b-relocated.md")).toBe(true);
    await service.open(C);
    expect(await service.rename("a.md")).toBe(true);

    const bRelocated = "/notes/b-relocated.md";
    vi.setSystemTime(new Date(50_000));
    await native.setAsideBody(bRelocated, "STASH_N_AT_B", null);

    const aList = await listHistory(A);
    expect(aList.entries).toHaveLength(1);
    expect((await readHistoryVersion(A, aList.entries[0]!.id)).content).toBe("STASH_X_AT_C");

    const bList = await listHistory(bRelocated);
    const bBodies = (
      await Promise.all(
        bList.entries.map((e) => readHistoryVersion(bRelocated, e.id).then((v) => v.content)),
      )
    ).sort();
    expect(bBodies).toEqual(["STASH_M_AT_A", "STASH_N_AT_B"]);
  });

  it("AC-S-13 AC-T-7: 旧削除失敗後に旧ファイル名が別文書へ再利用され改名連鎖しても、別文書の退避 M が混入・消失せず読取不能時も保護される", async () => {
    const C = "/notes/c.md";
    const service = new DocumentService();
    externalWrite(C, "# C\n");
    vi.setSystemTime(new Date(1000));
    await native.setAsideBody(A, "M", null);
    vi.setSystemTime(new Date(2000));
    await native.setAsideBody(C, "X", null);

    // 1. a -> b のときだけ旧 M の削除に失敗させ、直後に解除する。
    setFallbackDiscardedRelocateMode("delete-fail");
    await service.open(A);
    expect(await service.rename("b-moved.md")).toBe(true);
    const bMoved = "/notes/b-moved.md";
    setFallbackDiscardedRelocateMode("ok");

    // 2. 掃除を挟まず c -> a。再利用した a の一覧には X のみが並ぶ（b の M は混入しない）。
    await service.open(C);
    expect(await service.rename("a.md")).toBe(true);
    const aAfterReuse = await listHistory(A);
    const aReuseBodies = await Promise.all(
      aAfterReuse.entries.map((e) => readHistoryVersion(A, e.id).then((v) => v.content)),
    );
    expect(aReuseBodies).toEqual(["X"]);

    // 3. a -> z -> w と改名連鎖し、b に N を退避しても b に M・N、w に X のみが残る。
    expect(await service.rename("z.md")).toBe(true);
    expect(await service.rename("w.md")).toBe(true);
    const W = "/notes/w.md";
    vi.setSystemTime(new Date(3000));
    await native.setAsideBody(bMoved, "N", null);

    const bList = await listHistory(bMoved);
    const bBodies = (
      await Promise.all(
        bList.entries.map((e) => readHistoryVersion(bMoved, e.id).then((v) => v.content)),
      )
    ).sort();
    expect(bBodies).toEqual(["M", "N"]);

    const wList = await listHistory(W);
    const wBodies = await Promise.all(
      wList.entries.map((e) => readHistoryVersion(W, e.id).then((v) => v.content)),
    );
    expect(wBodies).toEqual(["X"]);
    expect((await listHistory(A)).entries).toEqual([]);

    // 4. 読取不能（read-fail）時は掃除も再移行も行わず既存退避をすべて保護する。
    const D = "/notes/d.md";
    externalWrite(D, "# D\n");
    vi.setSystemTime(new Date(4000));
    await native.setAsideBody(D, "D_STASH", null);
    setFallbackDiscardedRelocateMode("delete-fail");
    await service.open(D);
    expect(await service.rename("e.md")).toBe(true);
    const E = "/notes/e.md";
    const countBeforeReadFail = recoveryState().discarded.length;

    setFallbackDiscardedRelocateMode("read-fail");
    vi.setSystemTime(new Date(5000));
    await native.setAsideBody(E, "E_NEW", null);
    // 読取不能中は重複掃除を保留するため、物理件数は減らない（+1 のみ）。
    expect(recoveryState().discarded.length).toBe(countBeforeReadFail + 1);

    setFallbackDiscardedRelocateMode("ok");
    vi.setSystemTime(new Date(6000));
    await native.setAsideBody(E, "E_AFTER_UNLOCK", null);
    const eList = await listHistory(E);
    const eBodies = (
      await Promise.all(
        eList.entries.map((e) => readHistoryVersion(E, e.id).then((v) => v.content)),
      )
    ).sort();
    expect(eBodies).toEqual(["D_STASH", "E_AFTER_UNLOCK", "E_NEW"]);
  });

  it("AC-S-13 AC-T-7: 読取失敗中の改名後に旧ファイル名が別文書へ再利用され掃除が走っても、X が w に残り q へ混入しない", async () => {
    const C = "/notes/c.md";
    const D = "/notes/d.md";
    const service = new DocumentService();
    externalWrite(C, "# C\n");
    externalWrite(D, "# D\n");
    vi.setSystemTime(new Date(1000));
    await native.setAsideBody(A, "M", null);
    vi.setSystemTime(new Date(2000));
    await native.setAsideBody(C, "X", null);

    // 1. a -> b で旧 M の削除だけ拒否し、解除して c -> a。
    setFallbackDiscardedRelocateMode("delete-fail");
    await service.open(A);
    expect(await service.rename("b-p4.md")).toBe(true);
    const B = "/notes/b-p4.md";
    setFallbackDiscardedRelocateMode("ok");

    await service.open(C);
    expect(await service.rename("a.md")).toBe(true);
    const aAfterReuse = await listHistory(A);
    expect(
      await Promise.all(
        aAfterReuse.entries.map((e) => readHistoryVersion(A, e.id).then((v) => v.content)),
      ),
    ).toEqual(["X"]);

    // 2. read-fail 中に a -> z（本文ファイル改名のみ成功）し、解除後に z -> w。
    setFallbackDiscardedRelocateMode("read-fail");
    expect(await service.rename("z.md")).toBe(true);
    setFallbackDiscardedRelocateMode("ok");
    expect(await service.rename("w.md")).toBe(true);
    const W = "/notes/w.md";

    // 3. Y を退避した d -> a、a -> q、b への追加退避で掃除。
    vi.setSystemTime(new Date(3000));
    await native.setAsideBody(D, "Y", null);
    await service.open(D);
    expect(await service.rename("a.md")).toBe(true);
    expect(await service.rename("q.md")).toBe(true);
    const Q = "/notes/q.md";

    vi.setSystemTime(new Date(4000));
    await native.setAsideBody(B, "N", null);

    const bBodies = (
      await Promise.all(
        (await listHistory(B)).entries.map((e) =>
          readHistoryVersion(B, e.id).then((v) => v.content),
        ),
      )
    ).sort();
    expect(bBodies).toEqual(["M", "N"]);

    const wBodies = await Promise.all(
      (await listHistory(W)).entries.map((e) =>
        readHistoryVersion(W, e.id).then((v) => v.content),
      ),
    );
    expect(wBodies).toEqual(["X"]);

    const qBodies = await Promise.all(
      (await listHistory(Q)).entries.map((e) =>
        readHistoryVersion(Q, e.id).then((v) => v.content),
      ),
    );
    expect(qBodies).toEqual(["Y"]);

    expect((await listHistory(A)).entries).toEqual([]);
    expect((await listHistory("/notes/z.md")).entries).toEqual([]);
  });

  it("AC-S-13 AC-T-7: 同じ stashId でも本文が異なる 2 件は掃除で重複削除されず両方個別に読み出せる", async () => {
    const B = "/notes/b.md";
    vi.setSystemTime(new Date(1000));
    seedFallbackDiscardedRecord({
      stashId: "stash-shared-01",
      relocationGen: 0,
      path: A,
      content: "BODY_M1",
      savedAt: 1000,
    });
    seedFallbackDiscardedRecord({
      stashId: "stash-shared-01",
      relocationGen: 1,
      path: A,
      content: "BODY_B_DIVERGED",
      savedAt: 1000,
    });

    // 別文書への退避で掃除が走っても、本文の異なる 2 件はどちらも消されない。
    vi.setSystemTime(new Date(2000));
    await native.setAsideBody(B, "OTHER_DOC_EXTRA", null);

    const aList = await listHistory(A);
    expect(aList.entries).toHaveLength(2);
    expect(new Set(aList.entries.map((e) => e.id)).size).toBe(2);
    const aBodies = (
      await Promise.all(
        aList.entries.map((e) => readHistoryVersion(A, e.id).then((v) => v.content)),
      )
    ).sort();
    expect(aBodies).toEqual(["BODY_B_DIVERGED", "BODY_M1"]);
  });
});
