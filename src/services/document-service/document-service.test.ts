/**
 * Save state machine のテスト。
 * .specs/quality/test-strategy.md §3 に対応する。
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentService, AUTOSAVE_DELAY } from "./index";
import {
  externalDelete,
  externalWrite,
  fallbackKeptExternals,
  resetFallback,
  setFallbackDelay,
  setFallbackExternalKeepError,
  recoveryState,
  seedRecovery,
  setFallbackRecoveryWriteError,
  setFallbackSaveError,
} from "@/services/native-bridge/browser-fallback";
import * as native from "@/services/native-bridge";

async function settle() {
  // マイクロタスクを流す。
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("DocumentService", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    setFallbackDelay(0);
    resetFallback();
    vi.useFakeTimers();
  });

  it("AC-J: Autosave をオフにすると保留中のタイマーを解除し、明示保存はできる", async () => {
    const service = new DocumentService();
    await service.open("/notes/a.md");
    service.edit("手動保存");
    service.setAutosave(false);
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DELAY);
    expect(service.session?.saveState).toBe("dirty");
    await service.save();
    expect((await native.readDocument("/notes/a.md")).content).toBe("手動保存");
    service.edit("自動保存");
    service.setAutosave(true);
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DELAY);
    expect((await native.readDocument("/notes/a.md")).content).toBe("自動保存");
  });

  it("AC-J: 破棄を確認したあとに編集された版は閉じない", async () => {
    const service = new DocumentService();
    await service.open("/notes/a.md");
    service.handleExternalDelete("/notes/a.md");
    const confirmed = service.session!;
    service.edit("追加した変更");
    expect(await service.close(confirmed)).toBe(false);
    expect(service.session?.text).toBe("追加した変更");
    expect(await service.close(service.session!)).toBe(true);
    expect(service.session).toBeNull();
  });

  it("連続で選択したときに先に選んだノートの読込が遅れても戻らない", async () => {
    const service = new DocumentService();
    await service.open("/notes/a.md");
    setFallbackDelay(50);
    const first = service.open("/notes/b.md");
    await settle();
    setFallbackDelay(0);
    await service.open("/notes/a.md");
    await vi.advanceTimersByTimeAsync(50);
    expect(await first).toBe(false);
    expect(service.session?.path).toBe("/notes/a.md");
  });

  it("AC-J: 保存に失敗したら切替も終了もせず、再試行まで本文を保持する", async () => {
    const service = new DocumentService();
    await service.open("/notes/a.md");
    service.edit("手元の変更");
    vi.spyOn(native, "saveDocument").mockRejectedValueOnce(
      new native.NativeError("PERMISSION_DENIED"),
    );
    await service.open("/notes/b.md");
    await service.close();
    expect(service.session).toMatchObject({
      path: "/notes/a.md",
      text: "手元の変更",
      saveState: "save_error",
    });
    await service.retry();
    expect((await native.readDocument("/notes/a.md")).content).toBe("手元の変更");
  });

  it("AC-J: 切替の保存中に入力が続いても最後の変更まで保存する", async () => {
    const service = new DocumentService();
    await service.open("/notes/a.md");
    service.edit("first");
    setFallbackDelay(50);
    const opening = service.open("/notes/b.md");
    await vi.advanceTimersByTimeAsync(25);
    service.edit("second");
    // 2 回の保存、snapshot の削除、次の文書と snapshot の読み出しを完了させる。
    await vi.runAllTimersAsync();
    await opening;
    setFallbackDelay(0);
    expect((await native.readDocument("/notes/a.md")).content).toBe("second");
    expect(service.session?.path).toBe("/notes/b.md");
  });

  it("AC-J: 次の文書の読込中に入力しても未保存の本文を捨てない", async () => {
    const service = new DocumentService();
    await service.open("/notes/a.md");
    setFallbackDelay(50);
    const opening = service.open("/notes/b.md");
    await vi.advanceTimersByTimeAsync(25);
    service.edit("入力中");
    await vi.advanceTimersByTimeAsync(200);
    await opening;
    setFallbackDelay(0);
    expect((await native.readDocument("/notes/a.md")).content).toBe("入力中");
  });

  it("AC-K: 外部変更の読込中に編集したら競合にし、切替で破棄しない", async () => {
    const service = new DocumentService();
    await service.open("/notes/a.md");
    externalWrite("/notes/a.md", "theirs");
    const revision = await native.documentRevision("/notes/a.md");
    const reading = service.handleExternalChange("/notes/a.md", revision);
    service.edit("mine");
    await reading;
    await service.open("/notes/b.md");
    expect(service.session).toMatchObject({ text: "mine", saveState: "conflict" });
    expect((await native.readDocument("/notes/a.md")).content).toBe("theirs");
  });

  it("AC-K: 遅れて返った外部変更を別の文書へ流し込まない", async () => {
    const service = new DocumentService();
    await service.open("/notes/a.md");
    externalWrite("/notes/a.md", "theirs");
    const revision = await native.documentRevision("/notes/a.md");
    setFallbackDelay(50);
    const reading = service.handleExternalChange("/notes/a.md", revision);
    setFallbackDelay(0);
    await service.open("/notes/b.md");
    const before = service.session;
    await vi.advanceTimersByTimeAsync(50);
    await reading;
    expect(service.session).toBe(before);
  });

  it("AC-K: 外部削除後に追記しても自動保存や Ctrl+S で復活させない", async () => {
    const service = new DocumentService();
    await service.open("/notes/a.md");
    const save = vi.spyOn(native, "saveDocument");
    service.edit("first");
    service.handleExternalDelete("/notes/a.md");
    service.edit("second");
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DELAY);
    await service.save();
    expect(save).not.toHaveBeenCalled();
    expect(service.session).toMatchObject({ text: "second", saveState: "missing" });
  });

  it("AC-K: 外部版を取得できないときは無条件上書きしない", async () => {
    const service = new DocumentService();
    await service.open("/notes/a.md");
    service.edit("mine");
    externalWrite("/notes/a.md", "theirs");
    await service.save();
    vi.spyOn(native, "documentRevision").mockRejectedValueOnce(new native.NativeError("IO_ERROR"));
    await service.keepMine().catch(() => {});
    expect(service.session?.saveState).toBe("conflict");
    expect((await native.readDocument("/notes/a.md")).content).toBe("theirs");
  });

  it("clean → dirty → saving → clean", async () => {
    const service = new DocumentService();
    await service.open("/notes/a.md");
    expect(service.session?.saveState).toBe("clean");

    service.edit("# A changed\n");
    expect(service.session?.saveState).toBe("dirty");

    await vi.advanceTimersByTimeAsync(AUTOSAVE_DELAY);
    await settle();
    expect(service.session?.saveState).toBe("clean");

    const saved = await native.readDocument("/notes/a.md");
    expect(saved.content).toBe("# A changed\n");
  });

  it("編集していなければ autosave しない", async () => {
    const service = new DocumentService();
    await service.open("/notes/a.md");
    const before = service.session?.revision;
    service.edit("# A\n"); // 同じ内容
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DELAY);
    await settle();
    expect(service.session?.revision).toEqual(before);
    expect(service.session?.saveState).toBe("clean");
  });

  it("autosave は最後の入力から数える（debounce）", async () => {
    const service = new DocumentService();
    await service.open("/notes/a.md");

    service.edit("1");
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DELAY - 100);
    service.edit("12");
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DELAY - 100);
    expect(service.session?.saveState).toBe("dirty");

    await vi.advanceTimersByTimeAsync(100);
    await settle();
    expect(service.session?.saveState).toBe("clean");
  });

  it("保存中に編集されたら dirty のまま、本文を巻き戻さない", async () => {
    const service = new DocumentService();
    await service.open("/notes/a.md");

    // IO を飛ばしている最中に編集が入る状況を作る。
    setFallbackDelay(50);
    service.edit("first");
    const saving = service.save();
    await settle();
    expect(service.session?.saveState).toBe("saving");

    service.edit("second");
    await vi.advanceTimersByTimeAsync(50);
    await saving;
    await settle();
    setFallbackDelay(0);

    // 保存が終わっても、保存中に入力された内容を巻き戻さない。
    expect(service.session?.text).toBe("second");
    expect(service.session?.saveState).toBe("dirty");
  });

  it("flush は保留中の autosave を即座に走らせる", async () => {
    const service = new DocumentService();
    await service.open("/notes/a.md");
    service.edit("flushed");
    await service.flush();
    await settle();
    expect(service.session?.saveState).toBe("clean");
    expect((await native.readDocument("/notes/a.md")).content).toBe("flushed");
  });

  it("clean のまま外部変更が来たら reload する", async () => {
    const service = new DocumentService();
    await service.open("/notes/a.md");

    externalWrite("/notes/a.md", "# from outside\n");
    const revision = await native.documentRevision("/notes/a.md");
    await service.handleExternalChange("/notes/a.md", revision);

    expect(service.session?.text).toBe("# from outside\n");
    expect(service.session?.saveState).toBe("clean");
  });

  it("外部変更の読み込み失敗からの再試行は、clean なら読み直し、失敗後に打鍵した dirty なら本文を置き換えず競合にする（ADR-036 §2.2(B)）", async () => {
    const service = new DocumentService();
    service.setAutosave(false);
    await service.open("/notes/a.md");

    // 1) 読み込みに失敗 → clean のまま再試行 → 読み直す。
    externalWrite("/notes/a.md", "# from outside\n");
    const revision = await native.documentRevision("/notes/a.md");
    const failing = vi
      .spyOn(native, "readDocument")
      .mockRejectedValueOnce(new native.NativeError("IO_ERROR"));
    await expect(service.handleExternalChange("/notes/a.md", revision)).rejects.toThrow();
    failing.mockRestore();
    expect(service.session?.saveState).toBe("clean");
    await service.retryExternalChange("/notes/a.md");
    expect(service.session?.text).toBe("# from outside\n");
    expect(service.session?.saveState).toBe("clean");

    // 2) 読み込みに失敗 → 打鍵して dirty → 再試行 → 本文は残り、競合で選ばせる。
    externalWrite("/notes/a.md", "# again\n");
    const again = await native.documentRevision("/notes/a.md");
    vi.spyOn(native, "readDocument").mockRejectedValueOnce(new native.NativeError("IO_ERROR"));
    await expect(service.handleExternalChange("/notes/a.md", again)).rejects.toThrow();
    service.edit("# mine\n");
    await service.retryExternalChange("/notes/a.md");
    expect(service.session?.text).toBe("# mine\n");
    expect(service.session?.saveState).toBe("conflict");
    expect(service.session?.problem?.kind).toBe("conflict");
    expect((await native.readDocument("/notes/a.md")).content).toBe("# again\n");
  });

  it("ディスクから読み直したときだけ loadId が増え、自分の編集・保存では増えない", async () => {
    const service = new DocumentService();
    await service.open("/notes/a.md");
    const opened = service.store.get().loadId;

    service.edit("# A edited\n");
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DELAY);
    await settle();
    expect(service.session?.saveState).toBe("clean");
    expect(service.store.get().loadId).toBe(opened);

    // clean のまま外部変更 → 読み直し（Editor はこれを key に作り直す）。
    externalWrite("/notes/a.md", "# from outside\n");
    await service.handleExternalChange("/notes/a.md", await native.documentRevision("/notes/a.md"));
    const reloaded = service.store.get().loadId;
    expect(reloaded).toBeGreaterThan(opened);

    // dirty で外部変更 → conflict。本文は変えないので増えない。
    service.edit("mine");
    externalWrite("/notes/a.md", "theirs");
    await service.handleExternalChange("/notes/a.md", await native.documentRevision("/notes/a.md"));
    expect(service.store.get().loadId).toBe(reloaded);

    // conflict を「ディスクから再読込」で解く → 増える。
    await service.reloadFromDisk();
    const resolved = service.store.get().loadId;
    expect(resolved).toBeGreaterThan(reloaded);

    // 開いている文書をもう一度開いても増えない（Editor のカーソルを保つ）。
    await service.open("/notes/a.md");
    expect(service.store.get().loadId).toBe(resolved);
  });

  it("dirty で外部変更が来たら conflict になり、上書きしない", async () => {
    const service = new DocumentService();
    await service.open("/notes/a.md");
    service.edit("mine");

    externalWrite("/notes/a.md", "theirs");
    const revision = await native.documentRevision("/notes/a.md");
    await service.handleExternalChange("/notes/a.md", revision);

    expect(service.session?.saveState).toBe("conflict");
    // 自分の変更は memory に残っている
    expect(service.session?.text).toBe("mine");

    // conflict 中は autosave が走らない
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DELAY * 3);
    await settle();
    expect((await native.readDocument("/notes/a.md")).content).toBe("theirs");
  });

  it("conflict から keep mine で自分の内容を保存できる", async () => {
    const service = new DocumentService();
    await service.open("/notes/a.md");
    service.edit("mine");
    externalWrite("/notes/a.md", "theirs");
    await service.handleExternalChange("/notes/a.md", await native.documentRevision("/notes/a.md"));

    await service.keepMine();
    await settle();

    expect(service.session?.saveState).toBe("clean");
    expect((await native.readDocument("/notes/a.md")).content).toBe("mine");
  });

  it("AC-T-6: keep mine は外部の版を保存 command の中で履歴に残してから上書きする", async () => {
    const service = new DocumentService();
    await service.open("/notes/a.md");
    service.edit("mine");
    externalWrite("/notes/a.md", "theirs");
    await service.handleExternalChange("/notes/a.md", await native.documentRevision("/notes/a.md"));
    const save = vi.spyOn(native, "saveDocument");

    await service.keepMine();
    await settle();

    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0]![0]).toMatchObject({ keepExternal: true });
    expect(fallbackKeptExternals()).toEqual([{ path: "/notes/a.md", content: "theirs" }]);
    expect((await native.readDocument("/notes/a.md")).content).toBe("mine");
  });

  it.each([
    ["EXTERNAL_NOT_KEPT", "failed", "外部の版を履歴に残せませんでした。"],
    ["EXTERNAL_TOO_LARGE", "too_large", "外部の版が大きすぎて履歴に残せません。"],
  ] as const)(
    "AC-T-6: 外部の版を残せない（%s）なら上書きせず、B のまま競合に戻る",
    async (code, notKept, message) => {
      const service = new DocumentService();
      await service.open("/notes/a.md");
      const base = service.session!.revision;
      service.edit("mine");
      externalWrite("/notes/a.md", "theirs");
      const b = await native.documentRevision("/notes/a.md");
      await service.handleExternalChange("/notes/a.md", b);
      setFallbackExternalKeepError(code);

      await service.keepMine();
      await settle();

      expect((await native.readDocument("/notes/a.md")).content).toBe("theirs");
      expect(service.session?.saveState).toBe("conflict");
      expect(service.session?.problem).toEqual({ kind: "conflict", message, notKept });
      expect(service.session?.text).toBe("mine");
      expect(service.store.get().incoming?.revision.contentHash).toBe(b.contentHash);
      // B は照合にだけ使い、基準版にしない（復旧用の控えが B を元にしたことにならない）。
      expect(service.session?.revision).toEqual(base);
      // 競合のまま autosave も走らない。
      await vi.advanceTimersByTimeAsync(AUTOSAVE_DELAY * 3);
      expect((await native.readDocument("/notes/a.md")).content).toBe("theirs");

      // 残せるようになれば「もう一度試す」（= keepMine）で B を残してから書ける。
      setFallbackExternalKeepError(null);
      await service.keepMine();
      await settle();
      expect((await native.readDocument("/notes/a.md")).content).toBe("mine");
      expect(service.session?.saveState).toBe("clean");
      expect(fallbackKeptExternals()).toEqual([{ path: "/notes/a.md", content: "theirs" }]);
    },
  );

  /**
   * 保存 command の応答の直前に、watcher の通知を 1 回挟む（実時間に頼らず順序を固定する）。
   * keepMine の保存は incoming を消して基準版 A のまま進むので、B の重複通知を A と比べると新しい変更と誤る。
   */
  async function keepMineWithNotificationDuringSave(
    keepError: "EXTERNAL_NOT_KEPT" | "EXTERNAL_TOO_LARGE" | null,
    during: "B" | "C",
  ) {
    const service = new DocumentService();
    await service.open("/notes/a.md");
    const base = service.session!.revision;
    service.edit("mine");
    externalWrite("/notes/a.md", "B");
    const b = await native.documentRevision("/notes/a.md");
    await service.handleExternalChange("/notes/a.md", b);
    setFallbackExternalKeepError(keepError);
    const real = native.saveDocument;
    vi.spyOn(native, "saveDocument").mockImplementationOnce(async (input) => {
      if (during === "B") {
        await service.handleExternalChange("/notes/a.md", b);
      } else {
        externalWrite("/notes/a.md", "C");
        await service.handleExternalChange("/notes/a.md", await native.documentRevision("/notes/a.md"));
      }
      return real(input);
    });
    await service.keepMine();
    await settle();
    return { service, base, b };
  }

  it("AC-T-6: 保存中に B の重複通知が届いても、成功した保存を競合で覆わない", async () => {
    const { service } = await keepMineWithNotificationDuringSave(null, "B");

    expect((await native.readDocument("/notes/a.md")).content).toBe("mine");
    expect(service.session?.saveState).toBe("clean");
    expect(service.session?.problem).toBeNull();
    expect(service.session?.revision?.contentHash).toBe(
      (await native.documentRevision("/notes/a.md")).contentHash,
    );
    expect(fallbackKeptExternals()).toEqual([{ path: "/notes/a.md", content: "B" }]);
  });

  it.each([
    ["EXTERNAL_NOT_KEPT", "failed", "外部の版を履歴に残せませんでした。"],
    ["EXTERNAL_TOO_LARGE", "too_large", "外部の版が大きすぎて履歴に残せません。"],
  ] as const)(
    "AC-T-6: 保存中に B の重複通知が届いても、外部の版を残せない理由（%s）を隠さない",
    async (code, notKept, message) => {
      const { service, base, b } = await keepMineWithNotificationDuringSave(code, "B");

      expect((await native.readDocument("/notes/a.md")).content).toBe("B");
      expect(service.session?.saveState).toBe("conflict");
      expect(service.session?.problem).toEqual({ kind: "conflict", message, notKept });
      expect(service.store.get().incoming?.revision.contentHash).toBe(b.contentHash);
      expect(service.session?.revision).toEqual(base);
    },
  );

  it("AC-T-8: 保存中に新しい C が届いたら、C を上書きせず競合のままにする", async () => {
    const { service, base } = await keepMineWithNotificationDuringSave(null, "C");

    expect((await native.readDocument("/notes/a.md")).content).toBe("C");
    expect(service.session?.saveState).toBe("conflict");
    expect(service.session?.problem?.notKept).toBeUndefined();
    expect(service.store.get().incoming?.revision.contentHash).toBe(
      (await native.documentRevision("/notes/a.md")).contentHash,
    );
    expect(service.session?.revision).toEqual(base);
    expect(fallbackKeptExternals()).toEqual([]);
  });

  it("AC-T-8: keep mine は競合を知らせた版 B にだけ書き、あとから届いた C を上書きしない", async () => {
    const service = new DocumentService();
    await service.open("/notes/a.md");
    service.edit("mine");
    externalWrite("/notes/a.md", "B");
    await service.handleExternalChange("/notes/a.md", await native.documentRevision("/notes/a.md"));
    // C の通知が届く前に選ぶ。
    externalWrite("/notes/a.md", "C");

    await service.keepMine();
    await settle();

    expect((await native.readDocument("/notes/a.md")).content).toBe("C");
    expect(fallbackKeptExternals()).toEqual([]);
    expect(service.session?.saveState).toBe("conflict");
    expect(service.session?.problem?.message).toBe("ファイルが外で再び変更されました。もう一度選んでください。");
  });

  /** dirty の文書に外部変更 B が来て、比べる画面を開いたところまで進める。 */
  async function openCompare(mine = "共通\n自分の行\n末尾", theirs = "共通\n外部の行\n末尾") {
    const service = new DocumentService();
    await service.open("/notes/a.md");
    service.edit(mine);
    externalWrite("/notes/a.md", theirs);
    await service.handleExternalChange("/notes/a.md", await native.documentRevision("/notes/a.md"));
    const compare = (await service.openConflictCompare())!;
    return { service, compare };
  }

  it("AC-T-11: 比べる画面を開くと、4 秒を待たずに今の自分の本文を recovery snapshot に書く", async () => {
    const { compare } = await openCompare();
    expect(compare.mine).toBe("共通\n自分の行\n末尾");
    expect(compare.theirs).toBe("共通\n外部の行\n末尾");
    expect(recoveryState().live.map((s) => s.content)).toEqual(["共通\n自分の行\n末尾"]);
  });

  it("AC-T-5: 部分的な取り込みは、自分の本文を退避し、B を履歴に残してから結果を書き、成功してから本文を替える", async () => {
    const { service, compare } = await openCompare();
    const loadId = service.store.get().loadId;
    const { outcome } = await service.decideConflict(compare.revision, { content: "共通\n外部の行\n末尾\n" });

    expect(outcome).toBe("resolved");
    expect((await native.readDocument("/notes/a.md")).content).toBe("共通\n外部の行\n末尾\n");
    expect(fallbackKeptExternals()).toEqual([{ path: "/notes/a.md", content: "共通\n外部の行\n末尾" }]);
    expect(recoveryState().discarded.map((s) => s.content)).toEqual(["共通\n自分の行\n末尾"]);
    expect(service.session?.text).toBe("共通\n外部の行\n末尾\n");
    expect(service.session?.saveState).toBe("clean");
    // Editor は作り直さない（App が 1 回の変更として入れ、Ctrl+Z で戻せる）。
    expect(service.store.get().loadId).toBe(loadId);
  });

  it.each([
    ["退避", () => setFallbackRecoveryWriteError("IO_ERROR")],
    ["記録", () => setFallbackExternalKeepError("EXTERNAL_NOT_KEPT")],
    ["書き込み", () => setFallbackSaveError("PERMISSION_DENIED")],
  ] as const)("AC-T-5: %s に失敗したら、原本も本文も変えず競合のまま", async (_step, fail) => {
    const { service, compare } = await openCompare();
    fail();
    const { outcome } = await service.decideConflict(compare.revision, { content: "結果" });
    await settle();

    expect(outcome).toBe("unresolved");
    expect((await native.readDocument("/notes/a.md")).content).toBe("共通\n外部の行\n末尾");
    expect(service.session?.text).toBe("共通\n自分の行\n末尾");
    // 書き込みの失敗でも save_error にせず、競合と B を保つ（差分の入口を残す。PR #117 レビュー P1）。
    expect(service.session?.saveState).toBe("conflict");
    expect(service.store.get().incoming?.revision.contentHash).toBe(compare.revision.contentHash);
    expect(service.session?.problem?.message).toBeTruthy();
    setFallbackRecoveryWriteError(null);
    setFallbackExternalKeepError(null);
    setFallbackSaveError(null);
  });

  it.each(["mine", "theirs", "partial"] as const)(
    "AC-T-8: 比べている間に C が届いたら、%s の決定で C を上書き・読込せず、選び直させる",
    async (kind) => {
      const { service, compare } = await openCompare();
      vi.setSystemTime(Date.now() + 1000);
      externalWrite("/notes/a.md", "C");
      await service.handleExternalChange("/notes/a.md", await native.documentRevision("/notes/a.md"));

      const decision = kind === "partial" ? { content: "結果" } : kind;
      expect((await service.decideConflict(compare.revision, decision)).outcome).toBe("changed");
      expect((await native.readDocument("/notes/a.md")).content).toBe("C");
      expect(service.session?.text).toBe("共通\n自分の行\n末尾");
      expect(service.session?.saveState).toBe("conflict");
      expect(service.session?.problem?.message).toBe("ファイルが外で再び変更されました。もう一度選んでください。");
      expect(fallbackKeptExternals()).toEqual([]);
      // 作り直すときは C と比べる。
      expect((await service.openConflictCompare())?.theirs).toBe("C");
    },
  );

  it.each(["mine", "theirs", "partial"] as const)(
    "AC-T-8: 通知の届かない C がディスクにあっても、%s の決定で C を上書き・読込しない",
    async (kind) => {
      const { service, compare } = await openCompare();
      vi.setSystemTime(Date.now() + 1000);
      externalWrite("/notes/a.md", "C");

      const decision = kind === "partial" ? { content: "結果" } : kind;
      expect((await service.decideConflict(compare.revision, decision)).outcome).toBe("changed");
      expect((await native.readDocument("/notes/a.md")).content).toBe("C");
      expect(service.session?.text).toBe("共通\n自分の行\n末尾");
      expect(service.session?.saveState).toBe("conflict");
      expect(fallbackKeptExternals()).toEqual([]);
      // 退避で空になった live の snapshot を書き直している（落ちても復元の確認に出る）。
      expect(recoveryState().live.map((s) => s.content)).toEqual(["共通\n自分の行\n末尾"]);
    },
  );

  it("AC-T-8: 退避の書き込み中にディスクが変わったら、結果を書かない", async () => {
    const { service, compare } = await openCompare();
    const realDiscard = native.setAsideBody;
    vi.spyOn(native, "setAsideBody").mockImplementationOnce(async (path, ...rest) => {
      vi.setSystemTime(Date.now() + 1000);
      externalWrite("/notes/a.md", "C");
      return realDiscard(path, ...rest);
    });
    expect((await service.decideConflict(compare.revision, { content: "結果" })).outcome).toBe("changed");
    expect((await native.readDocument("/notes/a.md")).content).toBe("C");
    expect(service.session?.saveState).toBe("conflict");
  });

  it.each([
    ["theirs", false],
    ["theirs", true],
    ["partial", false],
    ["partial", true],
  ] as const)(
    "AC-T-8: 退避の書き込み中に C に替わったら（%s・通知 %s）、入れも書きもせず選び直させ、live の snapshot を残す",
    async (kind, notify) => {
      const { service, compare } = await openCompare();
      const api = kind === "partial" ? "setAsideBody" : "discardRecoverySnapshot";
      const realDiscard = native[api] as (...args: unknown[]) => Promise<void>;
      vi.spyOn(native, api).mockImplementationOnce(async (path: string, ...rest: unknown[]) => {
        vi.setSystemTime(Date.now() + 1000);
        externalWrite("/notes/a.md", "C");
        if (notify) await service.handleExternalChange("/notes/a.md", await native.documentRevision("/notes/a.md"));
        return realDiscard(path, ...rest);
      });
      const decision = kind === "partial" ? { content: "結果" } : kind;
      expect((await service.decideConflict(compare.revision, decision)).outcome).toBe("changed");
      await settle();

      expect((await native.readDocument("/notes/a.md")).content).toBe("C");
      expect(service.session?.text).toBe("共通\n自分の行\n末尾");
      expect(service.session?.saveState).toBe("conflict");
      expect(service.session?.problem?.message).toBe("ファイルが外で再び変更されました。もう一度選んでください。");
      expect(recoveryState().live.map((r) => r.content)).toEqual(["共通\n自分の行\n末尾"]);
      expect((await service.openConflictCompare())?.theirs).toBe("C");
    },
  );

  it("P0: 部分的な取り込みのあと、控えの削除待ちに外部変更で読み直したら、組み立てた結果を Editor に流さない", async () => {
    const { service, compare } = await openCompare();
    const realClear = native.clearRecoverySnapshot;
    vi.spyOn(native, "clearRecoverySnapshot").mockImplementationOnce(async (path) => {
      vi.setSystemTime(Date.now() + 1000);
      externalWrite("/notes/a.md", "共通\n外部の行\n末尾");
      await service.handleExternalChange("/notes/a.md", await native.documentRevision("/notes/a.md"));
      return realClear(path);
    });
    const decided = await service.decideConflict(compare.revision, { content: "結果" });
    expect(decided).toEqual({ outcome: "resolved", apply: null });
    expect(service.session?.text).toBe("共通\n外部の行\n末尾");
    expect(service.session?.saveState).toBe("clean");
  });

  it("AC-T-7: すべて外部の版は読み直すだけで原本を書かず、先に自分の本文を discarded へ退避する", async () => {
    const { service, compare } = await openCompare();
    const save = vi.spyOn(native, "saveDocument");
    expect((await service.decideConflict(compare.revision, "theirs")).outcome).toBe("resolved");
    expect(save).not.toHaveBeenCalled();
    expect(service.session?.text).toBe("共通\n外部の行\n末尾");
    expect(recoveryState().discarded.map((s) => s.content)).toEqual(["共通\n自分の行\n末尾"]);
  });

  it("AC-T-6: すべて自分の版は B を履歴に残してから自分の本文を書く", async () => {
    const { service, compare } = await openCompare();
    expect((await service.decideConflict(compare.revision, "mine")).outcome).toBe("resolved");
    expect((await native.readDocument("/notes/a.md")).content).toBe("共通\n自分の行\n末尾");
    expect(fallbackKeptExternals()).toEqual([{ path: "/notes/a.md", content: "共通\n外部の行\n末尾" }]);
  });

  it("#116: 保存 command の応答前に届いた、B と同じ本文の書き直しは競合にせず、保存の成功を捨てない", async () => {
    const service = new DocumentService();
    await service.open("/notes/a.md");
    service.edit("mine");
    externalWrite("/notes/a.md", "B");
    const b = await native.documentRevision("/notes/a.md");
    await service.handleExternalChange("/notes/a.md", b);
    const real = native.saveDocument;
    vi.spyOn(native, "saveDocument").mockImplementationOnce(async (input) => {
      // 書く直前に、外で B と同じ本文が mtime だけ進めて書き直された。Rust は本文のハッシュで照合して書く。
      vi.setSystemTime(Date.now() + 1000);
      externalWrite("/notes/a.md", "B");
      await service.handleExternalChange("/notes/a.md", await native.documentRevision("/notes/a.md"));
      return real(input);
    });

    await service.keepMine();
    await settle();

    expect((await native.readDocument("/notes/a.md")).content).toBe("mine");
    expect(service.session?.saveState).toBe("clean");
    expect(service.session?.text).toBe("mine");
  });

  it.each(["keepMine", "partial", "save"] as const)(
    "#116: 書き込みのあと保存の応答が返る前に同じ本文が書き戻されたら（%s）、保存済みにも黙った読み直しにもせず、書いた本文で競合にする",
    async (kind) => {
      const { service, back, apply, written } = await saveWithWriteBack(kind, {});
      expect((await native.readDocument("/notes/a.md")).content).toBe(back);
      expect(service.session?.saveState).toBe("conflict");
      expect(service.session?.problem?.message).toBe(
        "保存したあと、ファイルが外で変更されました。差分を見て、残す内容を選んでください。",
      );
      // 書いたばかりの本文を画面からも控えからも消さない。Editor にも同じ本文を入れる（部分決定の apply）。
      expect(service.session?.text).toBe(written);
      expect(recoveryState().live.map((r) => r.content)).toEqual([written]);
      expect(apply).toBe(kind === "partial" ? written : null);
      expect(service.store.get().incoming?.revision.contentHash).toBe(
        (await native.documentRevision("/notes/a.md")).contentHash,
      );
      await vi.advanceTimersByTimeAsync(AUTOSAVE_DELAY * 2);
      expect((await native.readDocument("/notes/a.md")).content).toBe(back);
    },
  );

  it("書き込みの前に基準の本文が書き直されても（ふだんの保存）、保存は成功し、画面とディスクは新しい本文", async () => {
    const service = new DocumentService();
    await service.open("/notes/a.md");
    const base = (await native.readDocument("/notes/a.md")).content;
    service.edit("新しい本文");
    const real = native.saveDocument;
    vi.spyOn(native, "saveDocument").mockImplementationOnce(async (input) => {
      vi.setSystemTime(Date.now() + 1000);
      externalWrite("/notes/a.md", base);
      await service.handleExternalChange("/notes/a.md", await native.documentRevision("/notes/a.md"));
      return real(input);
    });

    await service.save();
    await settle();

    expect((await native.readDocument("/notes/a.md")).content).toBe("新しい本文");
    expect(service.session?.text).toBe("新しい本文");
    expect(service.session?.saveState).toBe("clean");
  });

  /**
   * 保存・競合解消の流れで確かめられなかったときは安全側に倒す（PR #117 再々レビュー）。
   * 書き込み → 応答前に書き戻しの通知 → 応答、の順に固定し、応答のあとの確認を失敗させる。
   */
  async function saveWithWriteBack(
    kind: "keepMine" | "partial" | "save",
    fail: { revision?: boolean; read?: boolean },
  ) {
    const service = new DocumentService();
    await service.open("/notes/a.md");
    const base = (await native.readDocument("/notes/a.md")).content;
    let back = base;
    let compare: Awaited<ReturnType<DocumentService["openConflictCompare"]>> = null;
    if (kind === "save") service.edit("新しい本文");
    else {
      service.edit("mine");
      externalWrite("/notes/a.md", "B");
      await service.handleExternalChange("/notes/a.md", await native.documentRevision("/notes/a.md"));
      back = "B";
      if (kind === "partial") compare = await service.openConflictCompare();
    }
    const real = native.saveDocument;
    vi.spyOn(native, "saveDocument").mockImplementationOnce(async (input) => {
      const written = await real(input);
      vi.setSystemTime(Date.now() + 1000);
      externalWrite("/notes/a.md", back);
      await service.handleExternalChange("/notes/a.md", await native.documentRevision("/notes/a.md"));
      if (fail.revision) vi.spyOn(native, "documentRevision").mockRejectedValueOnce(new native.NativeError("IO_ERROR"));
      if (fail.read) vi.spyOn(native, "readDocument").mockRejectedValueOnce(new native.NativeError("IO_ERROR"));
      return written;
    });
    let apply: string | null = null;
    if (kind === "save") await service.save();
    else if (kind === "keepMine") await service.keepMine();
    else apply = (await service.decideConflict(compare!.revision, { content: "結果" })).apply;
    await settle();
    return { service, back, apply, written: kind === "save" ? "新しい本文" : kind === "keepMine" ? "mine" : "結果" };
  }

  it.each([
    ["keepMine", false],
    ["partial", false],
    ["save", false],
    ["keepMine", true],
    ["partial", true],
    ["save", true],
  ] as const)(
    "確かめられないとき: 応答のあとの版の再照合に失敗したら（%s・読み直しも失敗 %s）、clean にせず書いた本文で競合にし、控えを残す",
    async (kind, read) => {
      const { service, written, apply } = await saveWithWriteBack(kind, { revision: true, read });
      expect(service.session?.saveState).toBe("conflict");
      expect(service.session?.problem?.message).toBe(
        "保存したあと、ファイルの今の内容を確かめられませんでした。差分を見て、残す内容を選んでください。",
      );
      expect(service.session?.text).toBe(written);
      expect(recoveryState().live.map((r) => r.content)).toEqual([written]);
      expect(apply).toBe(kind === "partial" ? written : null);
      // autosave も走らない（ディスクの書き戻しを上書きしない）。
      await vi.advanceTimersByTimeAsync(AUTOSAVE_DELAY * 2);
      expect(service.session?.saveState).toBe("conflict");
    },
  );

  it.each(["keepMine", "save"] as const)(
    "確かめているあいだに閉じても（%s）、確かめ終わるまで離れず、失敗したら競合と控えを残す",
    async (kind) => {
      const service = new DocumentService();
      await service.open("/notes/a.md");
      const base = (await native.readDocument("/notes/a.md")).content;
      let back = base;
      if (kind === "save") service.edit("新しい本文");
      else {
        service.edit("mine");
        externalWrite("/notes/a.md", "B");
        await service.handleExternalChange("/notes/a.md", await native.documentRevision("/notes/a.md"));
        back = "B";
      }
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const real = native.saveDocument;
      let closing: Promise<boolean> | null = null;
      vi.spyOn(native, "saveDocument").mockImplementationOnce(async (input) => {
        const written = await real(input);
        vi.setSystemTime(Date.now() + 1000);
        externalWrite("/notes/a.md", back);
        await service.handleExternalChange("/notes/a.md", await native.documentRevision("/notes/a.md"));
        // 再照合を止め、その間に閉じる操作を始める。
        vi.spyOn(native, "documentRevision").mockImplementationOnce(async () => {
          closing = service.close();
          await gate;
          throw new native.NativeError("IO_ERROR");
        });
        return written;
      });
      const saving = kind === "save" ? service.save() : service.keepMine();
      for (let i = 0; i < 50 && !closing; i += 1) await vi.advanceTimersByTimeAsync(0);
      expect(closing).not.toBeNull();
      // 確かめている間は離れない（close は保存の完了を待っている）。
      let left: boolean | null = null;
      void closing!.then((v) => (left = v));
      await vi.advanceTimersByTimeAsync(0);
      expect(left).toBeNull();
      release();
      await saving;
      expect(await closing!).toBe(false);
      expect(service.session?.saveState).toBe("conflict");
      const written = kind === "save" ? "新しい本文" : "mine";
      expect(service.session?.text).toBe(written);
      expect(recoveryState().live.map((r) => r.content)).toEqual([written]);
    },
  );

  /** PR #117 再々々々レビュー P1(1): 書けた直後・再照合中に原本が消えた。 */
  it.each(["saveDocument", "documentRevision"] as const)(
    "部分決定を書けたあと（%s の応答の前）に原本が消えたら、作り直さず missing のまま、書いた結果を本文・控えに残す",
    async (at) => {
      const { service, compare } = await openCompare();
      const remove = () => {
        externalDelete("/notes/a.md");
        service.handleExternalDelete("/notes/a.md");
      };
      const real = native.saveDocument;
      vi.spyOn(native, "saveDocument").mockImplementationOnce(async (input) => {
        const written = await real(input);
        if (at === "saveDocument") remove();
        else {
          vi.setSystemTime(Date.now() + 1000);
          externalWrite("/notes/a.md", compare.theirs);
          await service.handleExternalChange("/notes/a.md", await native.documentRevision("/notes/a.md"));
          const revision = native.documentRevision;
          vi.spyOn(native, "documentRevision").mockImplementationOnce(async (path) => {
            const now = await revision(path);
            remove();
            return now;
          });
        }
        return written;
      });
      expect(await service.decideConflict(compare.revision, { content: "結果" })).toEqual({
        outcome: "unresolved",
        apply: "結果",
      });
      expect(service.session?.saveState).toBe("missing");
      expect(service.session?.text).toBe("結果");
      expect(recoveryState().live.map((r) => r.content)).toEqual(["結果"]);
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(native.readDocument("/notes/a.md")).rejects.toMatchObject({ code: "NOT_FOUND" });
    },
  );

  it("部分決定の退避のあと、書く前に原本が消えたら、何も書かずに自分の本文を live の控えへすぐ戻す", async () => {
    const { service, compare } = await openCompare();
    const revision = native.documentRevision;
    vi.spyOn(native, "documentRevision").mockImplementationOnce(async (path) => {
      const now = await revision(path);
      externalDelete(path);
      service.handleExternalDelete(path);
      return now;
    });
    const decided = await service.decideConflict(compare.revision, { content: "結果" });
    expect(decided).toEqual({ outcome: "unresolved", apply: null });
    expect(service.session?.saveState).toBe("missing");
    expect(recoveryState().live.map((r) => r.content)).toEqual([compare.mine]);
  });

  /**
   * 部分決定の M を実際に書いたあと、応答の前に外部の版 C の通知が届き、旧原稿の確認画面で破棄を確定した。
   * 破棄の許可は旧原稿に対するもので、まだ画面に出ていない M には流用しない（banner の「ディスクから再読込」も同じ）。
   */
  it.each([
    ["破棄して閉じる", false],
    ["破棄して閉じる", true],
    ["ディスクから再読込", false],
    ["ディスクから再読込", true],
  ] as const)("保存の応答前に旧原稿の破棄を確定しても（%s・追記 %s）、書いた結果か追記を残し、C を上書きしない", async (how, typed) => {
    const { service, compare } = await openCompare();
    const real = native.saveDocument;
    let closing: Promise<boolean> | null = null;
    let closeSettled = false;
    let leaving: Promise<unknown> | null = null;
    vi.spyOn(native, "saveDocument").mockImplementationOnce(async (input) => {
      const written = await real(input);
      vi.setSystemTime(Date.now() + 1000);
      await change(service, "/notes/a.md", "C");
      closing = service.close().then((ok) => {
        closeSettled = true;
        return ok;
      });
      const asked = service.session!;
      expect(asked).toMatchObject({ text: compare.mine, saveState: "conflict" });
      leaving = how === "破棄して閉じる" ? service.close(asked) : service.reloadFromDisk();
      // 確定した破棄が進めるだけ進んでから、（追記と）応答が届く。
      await vi.advanceTimersByTimeAsync(0);
      expect(closeSettled).toBe(false);
      if (typed) service.edit("追記");
      return written;
    });
    const decided = await service.decideConflict(compare.revision, { content: "M" });
    expect(await closing!).toBe(false);
    const left = await leaving!;
    if (how === "破棄して閉じる") expect(left).toBe(false);
    const kept = typed ? "追記" : "M";
    expect(decided).toEqual({ outcome: typed ? expect.any(String) : "changed", apply: typed ? null : "M" });
    expect(service.session).toMatchObject({ text: kept, saveState: "conflict" });
    expect(recoveryState().live.map((r) => r.content)).toEqual([kept]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await native.readDocument("/notes/a.md")).content).toBe("C");
  });

  /**
   * PR #117 の 87e88b6 への独立レビュー P1。古い控えを開いたときの原本 B は、決定の照合先 C とも原稿の基準 A とも違う。
   * 部分決定 M が書けた直後に B へ書き戻された通知を「開いたときの版だから」と捨てると、M が保存済みのまま消える。
   */
  it("古い控えを開いたときの版へ書き戻されても、書込中の通知は捨てず、部分決定 M を本文・Editor・控えに残す", async () => {
    const path = "/notes/a.md";
    externalWrite(path, "A");
    const base = await native.documentRevision(path);
    seedRecovery(path, "mine1\ncommon\nmine2", base);
    vi.setSystemTime(Date.now() + 1000);
    externalWrite(path, "B");
    const service = new DocumentService();
    await service.open(path);
    expect(service.session?.saveState).toBe("recovered");
    service.acceptRecovered();
    await service.save();
    expect(service.session?.saveState).toBe("conflict");
    vi.setSystemTime(Date.now() + 1000);
    await change(service, path, "C1\ncommon\nC2");
    const compare = (await service.openConflictCompare())!;

    const M = "mine1\ncommon\nC2";
    const real = native.saveDocument;
    vi.spyOn(native, "saveDocument").mockImplementationOnce(async (input) => {
      const written = await real(input);
      vi.setSystemTime(Date.now() + 1000);
      await change(service, path, "B");
      return written;
    });
    expect(await service.decideConflict(compare.revision, { content: M })).toEqual({ outcome: "changed", apply: M });

    expect(service.session).toMatchObject({ text: M, saveState: "conflict" });
    expect(recoveryState().live.map((r) => r.content)).toEqual([M]);
    expect(await service.close()).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await native.readDocument(path)).content).toBe("B");
  });

  it.each([false, true])(
    "部分決定 M を書いているあいだに追記したら、M を追記で黙って上書きせず競合で選び直させる（外で上書き %s。M は退避もする）",
    async (overwritten) => {
      const { service, compare } = await openCompare();
      const real = native.saveDocument;
      vi.spyOn(native, "saveDocument").mockImplementationOnce(async (input) => {
        const written = await real(input);
        service.edit("追記");
        vi.setSystemTime(Date.now() + 1000);
        if (overwritten) await change(service, "/notes/a.md", "C");
        return written;
      });
      expect((await service.decideConflict(compare.revision, { content: "M" })).apply).toBe(null);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(service.session).toMatchObject({ text: "追記", saveState: "conflict" });
      expect((await service.openConflictCompare())?.theirs).toBe(overwritten ? "C" : "M");
      expect(recoveryState().live.map((r) => r.content)).toEqual(["追記"]);
      expect(recoveryState().discarded.some((r) => r.content === "M")).toBe(true);
    },
  );

  /** PR #117 の 42db480 への独立レビュー P1。C → B と戻るので書込は成功し、照合も一致するが、競合の表示は残る。 */
  it.each([false, true])(
    "書込の直前に追記と外部の B → C → B が重なっても、書けた M を控えに残し、あとの外部変更 D で失わない（控えの失敗 %s）",
    async (keepFails) => {
      const { service, compare } = await openCompare();
      const path = "/notes/a.md";
      const real = native.saveDocument;
      const realDiscard = native.setAsideBody;
      vi.spyOn(native, "saveDocument").mockImplementationOnce(async (input) => {
        service.edit("追記");
        for (const content of ["C", compare.theirs]) {
          vi.setSystemTime(Date.now() + 1000);
          await change(service, path, content);
        }
        const written = await real(input);
        // 先の退避（決める前の本文）は済んでいる。次の退避が M のもの。
        if (keepFails) vi.spyOn(native, "setAsideBody").mockRejectedValue(new native.NativeError("IO_ERROR"));
        return written;
      });
      await service.decideConflict(compare.revision, { content: "M" });
      expect((await native.readDocument(path)).content).toBe("M");
      expect(service.session).toMatchObject({ text: "追記", saveState: "conflict" });
      expect(recoveryState().live.map((r) => r.content)).toEqual(["追記"]);
      vi.setSystemTime(Date.now() + 1000);
      await change(service, path, "D");
      if (keepFails) {
        // 残せないうちは、上書き・再読込・破棄のどれでも競合を終えない。
        await service.keepMine();
        await service.reloadFromDisk().catch(() => {});
        expect(await service.close(service.session!)).toBe(false);
        expect(service.session).toMatchObject({ text: "追記", saveState: "conflict" });
        expect((await native.readDocument(path)).content).toBe("D");
        vi.spyOn(native, "setAsideBody").mockImplementation(realDiscard);
        await vi.advanceTimersByTimeAsync(10_000);
      }
      expect(recoveryState().discarded.map((r) => r.content)).toEqual([compare.mine, "M"]);
      expect(recoveryState().live.map((r) => r.content)).toEqual(["追記"]);
      await service.keepMine();
      expect(service.session?.saveState).toBe("clean");
    },
  );

  /**
   * PR #117 の 15e27fb への独立レビュー P1。M の退避を live の控えで中継すると、途中で停止したときに
   * 比べる画面を開いて控えに書いた追記が消える。止めた呼び出しは二度と返らず、新しいサービスで開き直す。
   */
  it.each(["直前", "直後"])("M の退避をやり直す%sに停止しても、控えにあった追記を再起動のあとで復元する", async (when) => {
    const { service, compare } = await openCompare();
    const path = "/notes/a.md";
    const realSave = native.saveDocument;
    const realAside = native.setAsideBody;
    vi.spyOn(native, "saveDocument").mockImplementationOnce(async (input) => {
      const written = await realSave(input);
      service.edit("追記 1");
      // 先の退避（決める前の本文）は済んでいる。M の退避を 1 度だけ失敗させる。
      vi.spyOn(native, "setAsideBody").mockRejectedValueOnce(new native.NativeError("IO_ERROR"));
      return written;
    });
    await service.decideConflict(compare.revision, { content: "M" });
    expect(service.session).toMatchObject({ text: "追記 1", saveState: "conflict" });
    service.edit("追記 2");
    await service.openConflictCompare();
    expect(recoveryState().live.map((r) => r.content)).toEqual(["追記 2"]);

    const retried = vi.fn();
    vi.spyOn(native, "setAsideBody").mockImplementationOnce(async (...args) => {
      if (when === "直後") await realAside(...args);
      retried();
      return new Promise<never>(() => {});
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(retried).toHaveBeenCalledTimes(1);

    vi.restoreAllMocks();
    const restarted = new DocumentService();
    await restarted.open(path);
    expect(restarted.session).toMatchObject({ text: "追記 2", saveState: "recovered" });
    expect((await native.readDocument(path)).content).toBe("M");
  });

  it("部分決定の退避のあと、書く前に停止しても、決める前の原稿を再起動のあとで復元する", async () => {
    const { service, compare } = await openCompare();
    vi.spyOn(native, "saveDocument").mockImplementationOnce(() => new Promise<never>(() => {}));
    void service.decideConflict(compare.revision, { content: "M" });
    await vi.advanceTimersByTimeAsync(0);
    expect(native.saveDocument).toHaveBeenCalledTimes(1);
    expect(recoveryState().discarded.map((r) => r.content)).toEqual([compare.mine]);
    vi.restoreAllMocks();
    const restarted = new DocumentService();
    await restarted.open("/notes/a.md");
    expect(restarted.session).toMatchObject({ text: compare.mine, saveState: "recovered" });
  });

  it.each(["順番を待つ", "応答を待つ"])("保存後の控えの削除が%sあいだに原本が外で消えたら、原稿を控えに残す", async (wait) => {
    const path = "/notes/a.md";
    const service = new DocumentService();
    await service.open(path);
    service.edit("保存した本文");
    await vi.advanceTimersByTimeAsync(0);
    await native.writeRecoverySnapshot(path, "保存した本文", service.session!.revision);
    const remove = () => {
      externalDelete(path);
      service.handleExternalDelete(path);
    };
    const realClear = native.clearRecoverySnapshot;
    const clear = vi.spyOn(native, "clearRecoverySnapshot").mockImplementationOnce(async (p) => {
      remove();
      return realClear(p);
    });
    if (wait === "順番を待つ") {
      const off = service.store.subscribe(() => {
        if (service.session?.saveState !== "clean") return;
        off();
        queueMicrotask(remove);
      });
    }
    await service.save();
    await vi.advanceTimersByTimeAsync(0);
    expect(service.session).toMatchObject({ text: "保存した本文", saveState: "missing" });
    expect(recoveryState().live.map((r) => r.content)).toEqual(["保存した本文"]);
    expect(clear).toHaveBeenCalledTimes(wait === "順番を待つ" ? 0 : 1);
  });

  /**
   * PR #117 の c6f2357 への独立レビュー P1（AC-T-11）。外部版を読み込むあいだの追記は、比べる画面に出る前に控えに書く。
   * 開いた瞬間に停止した想定で、時計を進めずに新しいサービスで開き直す。
   */
  it.each(["通常の入力", "IME の変換中", "控えを書き直すあいだの再編集"])(
    "AC-T-11: 比べる画面に出した本文は、その瞬間に停止しても復元できる（%s）",
    async (how) => {
      const { service } = await openCompare();
      const path = "/notes/a.md";
      await vi.advanceTimersByTimeAsync(10_000);
      const added = "共通\n自分の行\n末尾追記!";
      let expected = added;
      const realRead = native.readDocument;
      vi.spyOn(native, "readDocument").mockImplementationOnce(async (p) => {
        const doc = await realRead(p);
        if (how === "IME の変換中") service.markPendingEdit(path, service.store.get().loadId, () => added);
        else service.edit(added);
        if (how === "控えを書き直すあいだの再編集") {
          const realWrite = native.writeRecoverySnapshot;
          vi.spyOn(native, "writeRecoverySnapshot").mockImplementationOnce(async (...args) => {
            await realWrite(...args);
            expected = `${added}もう一度`;
            service.edit(expected);
          });
        }
        return doc;
      });
      const compare = await service.openConflictCompare();
      expect(compare?.mine).toBe(expected);
      expect(service.session?.text).toBe(expected);
      expect(recoveryState().live.map((r) => r.content)).toEqual([expected]);

      vi.restoreAllMocks();
      const restarted = new DocumentService();
      await restarted.open(path);
      expect(restarted.session).toMatchObject({ text: expected, saveState: "recovered" });
    },
  );

  /**
   * PR #117 の 182ac13 への独立レビュー P1（AC-T-11）。読み込みの前に書いた控えは、途中の定期書込で変わりうる。
   * 本文が書く前と同じに戻っても、控えが同じとは限らない。Editor を通らない編集（Front Matter）でも成り立つよう、
   * ここでは service.edit を直接呼ぶ（Editor の読み取り専用は App のテストで確かめる）。
   */
  it("AC-T-11: 読み込み中の「削除 → 定期書込 → 元に戻す → 応答 → 即再起動」でも、比べる画面に出した本文を復元できる", async () => {
    const { service } = await openCompare();
    const path = "/notes/a.md";
    const whole = "共通\n自分の行\n消すかもしれない末尾";
    service.edit(whole);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const realRead = native.readDocument;
    vi.spyOn(native, "readDocument").mockImplementationOnce(async (p) => {
      const doc = await realRead(p);
      await held;
      return doc;
    });
    const opening = service.openConflictCompare();
    await vi.advanceTimersByTimeAsync(0);
    expect(recoveryState().live.map((r) => r.content)).toEqual([whole]);
    service.edit("共通\n自分の行");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(recoveryState().live.map((r) => r.content)).toEqual(["共通\n自分の行"]);
    service.edit(whole);
    release();
    expect((await opening)?.mine).toBe(whole);
    expect(recoveryState().live.map((r) => r.content)).toEqual([whole]);

    vi.restoreAllMocks();
    const restarted = new DocumentService();
    await restarted.open(path);
    expect(restarted.session).toMatchObject({ text: whole, saveState: "recovered" });
  });

  it("比べる画面を開く途中で控えを書けなくても開き、書き直しを繰り返さず、次の周期で残す", async () => {
    const { service } = await openCompare();
    const realRead = native.readDocument;
    vi.spyOn(native, "readDocument").mockImplementationOnce(async (p) => {
      service.edit("追記");
      setFallbackRecoveryWriteError("IO_ERROR");
      return realRead(p);
    });
    expect((await service.openConflictCompare())?.mine).toBe("追記");
    setFallbackRecoveryWriteError(null);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(recoveryState().live.map((r) => r.content)).toEqual(["追記"]);
  });

  it("控えを書き直すあいだに届いた新しい外部版の通知を、比べる画面の版で消さない", async () => {
    const { service } = await openCompare();
    const path = "/notes/a.md";
    const realRead = native.readDocument;
    const realWrite = native.writeRecoverySnapshot;
    vi.spyOn(native, "readDocument").mockImplementationOnce(async (p) => {
      const doc = await realRead(p);
      service.edit("追記");
      vi.spyOn(native, "writeRecoverySnapshot").mockImplementationOnce(async (...args) => {
        vi.setSystemTime(Date.now() + 1000);
        await change(service, path, "C");
        return realWrite(...args);
      });
      return doc;
    });
    const compare = (await service.openConflictCompare())!;
    expect(service.store.get().incoming?.revision.contentHash).toBe((await native.documentRevision(path)).contentHash);
    expect((await service.decideConflict(compare.revision, "mine")).outcome).toBe("changed");
    expect((await native.readDocument(path)).content).toBe("C");
  });

  it("IME の変換中の本文を取り込んだら、同じ文字列で確定しても次の周期で控えに残す", async () => {
    const { service } = await openCompare();
    await vi.advanceTimersByTimeAsync(10_000);
    service.markPendingEdit("/notes/a.md", service.store.get().loadId, () => "変換した本文");
    expect(await service.flush()).toBe(false);
    service.edit("変換した本文");
    await vi.advanceTimersByTimeAsync(4_200);
    expect(recoveryState().live.map((r) => r.content)).toEqual(["変換した本文"]);
  });

  it("保存の準備を待つあいだの追記が控えにあれば、保存する古い本文で上書きせず、停止しても復元する", async () => {
    const service = new DocumentService();
    await service.open("/notes/a.md");
    service.edit("保存する本文");
    const realRead = native.readRecoverySnapshot;
    await vi.advanceTimersByTimeAsync(0);
    await native.writeRecoverySnapshot("/notes/a.md", "古い控え", service.session!.revision);
    (service as unknown as { snapshotMayExist: boolean }).snapshotMayExist = true;
    vi.spyOn(native, "readRecoverySnapshot").mockImplementationOnce(async (path) => {
      service.edit("保存中の追記");
      return realRead(path);
    });
    vi.spyOn(native, "saveDocument").mockImplementationOnce(() => new Promise<never>(() => {}));
    void service.save();
    await vi.advanceTimersByTimeAsync(0);
    expect(native.saveDocument).toHaveBeenCalledWith(expect.objectContaining({ content: "保存する本文" }));
    expect(recoveryState().live.map((r) => r.content)).toEqual(["保存中の追記"]);
  });

  it("読み直しが重なり、あとの読み直しが失敗したら、先の通知も失敗として返す（古い内容の警告を消さない）", async () => {
    const service = new DocumentService();
    await service.open("/notes/a.md");
    const real = native.readDocument;
    let second: Promise<void> | null = null;
    vi.spyOn(native, "readDocument")
      .mockImplementationOnce(async (path) => {
        vi.setSystemTime(Date.now() + 1000);
        externalWrite(path, "C");
        second = service.handleExternalChange(path, await native.documentRevision(path));
        await second.catch(() => {});
        return real(path);
      })
      .mockRejectedValueOnce(new native.NativeError("IO_ERROR"));
    externalWrite("/notes/a.md", "B");
    await expect(service.handleExternalChange("/notes/a.md", await native.documentRevision("/notes/a.md"))).rejects.toThrow();
    await expect(second).rejects.toThrow();
  });

  it("部分決定の決着では、session が結果になるのと同じ同期区間で Editor に渡し、控えの片付けを待たない", async () => {
    const { service, compare } = await openCompare();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const realClear = native.clearRecoverySnapshot;
    vi.spyOn(native, "clearRecoverySnapshot").mockImplementationOnce(async (path) => {
      await held;
      return realClear(path);
    });
    const shown: unknown[] = [];
    const show = vi.fn((content: string) => shown.push([content, service.session?.text, service.session?.saveState]));
    const deciding = service.decideConflict(compare.revision, { content: "M" }, show);
    expect(service.store.get().deciding).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(shown).toEqual([["M", "M", "clean"]]);
    expect(service.store.get().deciding).toBe(false);
    service.edit("M!");
    release();
    expect(await deciding).toEqual({ outcome: "resolved", apply: null });
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await native.readDocument("/notes/a.md")).content).toBe("M!");
    expect(show).toHaveBeenCalledTimes(1);
  });

  it("Editor に渡せなかったら、決める前の本文を残さずに結果で作り直す", async () => {
    const { service, compare } = await openCompare();
    const { loadId } = service.store.get();
    await service.decideConflict(compare.revision, { content: "M" }, () => {
      throw new Error("破棄済みの Editor");
    });
    expect(service.store.get().loadId).toBe(loadId + 1);
    expect(service.session).toMatchObject({ text: "M", saveState: "clean" });
  });

  it("部分決定を書けなかったら、Editor に渡さず、読み取り専用も解く", async () => {
    const { service, compare } = await openCompare();
    setFallbackSaveError("PERMISSION_DENIED");
    const show = vi.fn();
    expect((await service.decideConflict(compare.revision, { content: "M" }, show)).outcome).toBe("unresolved");
    expect(show).not.toHaveBeenCalled();
    expect(service.store.get().deciding).toBe(false);
  });

  it("決着のあとに遅れて届いた B の重複通知では読み直さず、mtime ごと B に戻されていたら読み直す", async () => {
    for (const restored of [false, true]) {
      resetFallback();
      const { service, compare } = await openCompare();
      const realClear = native.clearRecoverySnapshot;
      vi.spyOn(native, "clearRecoverySnapshot").mockImplementationOnce(async (path) => {
        if (restored) {
          externalWrite(path, compare.theirs);
          // 外のツールが mtime を保って B を戻した。版は B とまったく同じ。
          const realRevision = native.documentRevision;
          vi.spyOn(native, "documentRevision").mockImplementationOnce(async (p) => ({ ...(await realRevision(p)), modifiedAt: compare.revision.modifiedAt }));
        }
        await service.handleExternalChange(path, compare.revision);
        return realClear(path);
      });
      const { loadId } = service.store.get();
      await service.decideConflict(compare.revision, { content: "M" });
      expect(service.session).toMatchObject({ text: restored ? compare.theirs : "M", saveState: "clean" });
      expect(service.store.get().loadId - loadId).toBe(restored ? 1 : 0);
    }
  });

  /** PR #117 再々々々レビュー P1(2): 開いている途中の通知。読み込みの直後・応答の前に interrupt を差し込む。 */
  const openWith = (service: DocumentService, interrupt: () => Promise<void> | void) => {
    const real = native.readDocument;
    vi.spyOn(native, "readDocument").mockImplementationOnce(async (path) => {
      const doc = await real(path);
      vi.setSystemTime(Date.now() + 1000);
      await interrupt();
      return doc;
    });
    return service.open("/notes/a.md");
  };
  const change = async (service: DocumentService, path: string, content: string) => {
    externalWrite(path, content);
    await service.handleExternalChange(path, await native.documentRevision(path));
  };

  it("開いている途中に対象が変わり、続けて別のファイルの通知が届いても、新しい本文で開く", async () => {
    const service = new DocumentService();
    const opened = await openWith(service, async () => {
      await change(service, "/notes/a.md", "B");
      await change(service, "/notes/b.md", "別");
    });
    expect(opened).toBe(true);
    expect(service.session).toMatchObject({ text: "B", saveState: "clean" });
  });

  it("開いている途中に対象が消えたら、NOT_FOUND で開かず、古い本文を公開しない", async () => {
    const service = new DocumentService();
    const opening = openWith(service, () => {
      externalDelete("/notes/a.md");
      service.handleExternalDelete("/notes/a.md");
    });
    await expect(opening).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(service.session).toBeNull();
  });

  it("開いている途中に対象が変わり、読み直しに失敗したら、古い本文を一度も公開しない", async () => {
    const service = new DocumentService();
    const published: unknown[] = [];
    service.store.subscribe(() => published.push(service.session));
    const opening = openWith(service, async () => {
      await change(service, "/notes/a.md", "B");
      vi.spyOn(native, "readDocument").mockRejectedValueOnce(new native.NativeError("IO_ERROR"));
    });
    await expect(opening).rejects.toMatchObject({ code: "IO_ERROR" });
    expect(service.session).toBeNull();
    expect(published).toEqual([]);
  });

  it("同じ文書を続けて開いたとき、先の open の後始末で、あとの open に届いた通知を失わない", async () => {
    const service = new DocumentService();
    const real = native.readDocument;
    const gates: (() => void)[] = [];
    vi.spyOn(native, "readDocument").mockImplementation(async (path) => {
      const doc = await real(path);
      if (gates.length < 2) await new Promise<void>((resolve) => gates.push(resolve));
      return doc;
    });
    const first = service.open("/notes/a.md");
    await vi.advanceTimersByTimeAsync(0);
    const second = service.open("/notes/a.md");
    await vi.advanceTimersByTimeAsync(0);
    expect(gates).toHaveLength(2);
    gates[0]!();
    expect(await first).toBe(false);
    vi.setSystemTime(Date.now() + 1000);
    await change(service, "/notes/a.md", "B");
    gates[1]!();
    expect(await second).toBe(true);
    expect(service.session?.text).toBe("B");
  });

  it("読み直しの前に別の文書を選んだら、あとから選んだ文書を開く", async () => {
    const service = new DocumentService();
    let other: Promise<boolean> | null = null;
    const opened = await openWith(service, async () => {
      await change(service, "/notes/a.md", "B");
      other = service.open("/notes/b.md");
    });
    expect(opened).toBe(false);
    expect(await other!).toBe(true);
    expect(service.session?.path).toBe("/notes/b.md");
  });

  it.each([
    ["mine", "documentRevision"],
    ["theirs", "readDocument"],
  ] as const)(
    "確かめられないとき: 比べる画面から %s で決めるときに %s が失敗したら、決めずに競合のまま（例外を外へ出さない）",
    async (kind, api) => {
      const { service, compare } = await openCompare();
      vi.spyOn(native, api).mockRejectedValueOnce(new native.NativeError("IO_ERROR"));
      const decided = await service.decideConflict(compare.revision, kind);
      expect(decided).toEqual({ outcome: "unresolved", apply: null });
      expect((await native.readDocument("/notes/a.md")).content).toBe("共通\n外部の行\n末尾");
      expect(service.session?.text).toBe("共通\n自分の行\n末尾");
      expect(service.session?.saveState).toBe("conflict");
      expect(service.session?.problem?.message).toBe("ファイルの今の内容を確かめられないため、決めませんでした。");
    },
  );

  it.each(["theirs", "partial"] as const)(
    "確かめられないとき: 退避のあとの照合（%s）に失敗したら、読み込みも書き込みもせず競合のまま、live の snapshot を残す",
    async (kind) => {
      const { service, compare } = await openCompare();
      const api = kind !== "theirs" ? "setAsideBody" : "discardRecoverySnapshot";
      const realDiscard = native[api] as (...args: unknown[]) => Promise<void>;
      vi.spyOn(native, api).mockImplementationOnce(async (path: string, ...rest: unknown[]) => {
        vi.spyOn(native, "documentRevision").mockRejectedValueOnce(new native.NativeError("IO_ERROR"));
        return realDiscard(path, ...rest);
      });
      const decision = kind === "partial" ? { content: "結果" } : kind;
      expect((await service.decideConflict(compare.revision, decision)).outcome).toBe("unresolved");
      await settle();
      expect((await native.readDocument("/notes/a.md")).content).toBe("共通\n外部の行\n末尾");
      expect(service.session?.text).toBe("共通\n自分の行\n末尾");
      expect(service.session?.saveState).toBe("conflict");
      expect(recoveryState().live.map((r) => r.content)).toEqual(["共通\n自分の行\n末尾"]);
    },
  );

  it("確かめられないとき: 保存の照合で競合し、今の版も読めなければ、競合にして本文を残す（外部の版は選ぶときに確かめ直す）", async () => {
    const service = new DocumentService();
    await service.open("/notes/a.md");
    service.edit("新しい本文");
    externalWrite("/notes/a.md", "外部");
    vi.spyOn(native, "documentRevision").mockRejectedValueOnce(new native.NativeError("IO_ERROR"));
    await service.save();
    await settle();
    expect(service.session?.saveState).toBe("conflict");
    expect(service.session?.text).toBe("新しい本文");
    expect((await native.readDocument("/notes/a.md")).content).toBe("外部");
    // 選ぶときに今の版を確かめ直し、確かめたあとでもう一度選ばせる（控えなしで上書きしない）。
    await service.keepMine();
    expect((await native.readDocument("/notes/a.md")).content).toBe("外部");
    expect(service.session?.problem?.message).toBe("ファイルの現在の内容を確認しました。もう一度選んでください。");
  });

  it("確かめられないとき: 比べる画面を開くときに外部の版を読めなければ、開かずに競合のまま", async () => {
    const service = new DocumentService();
    await service.open("/notes/a.md");
    service.edit("mine");
    externalWrite("/notes/a.md", "B");
    await service.handleExternalChange("/notes/a.md", await native.documentRevision("/notes/a.md"));
    vi.spyOn(native, "readDocument").mockRejectedValueOnce(new native.NativeError("IO_ERROR"));
    await expect(service.openConflictCompare()).rejects.toThrow();
    expect(service.session?.saveState).toBe("conflict");
    expect(service.session?.text).toBe("mine");
  });

  it("#116: 保存成功後の控え削除待ちに届いた、B と同じ本文の新しい外部変更を見逃さない", async () => {
    const service = new DocumentService();
    await service.open("/notes/a.md");
    service.edit("mine");
    externalWrite("/notes/a.md", "B");
    const b = await native.documentRevision("/notes/a.md");
    await service.handleExternalChange("/notes/a.md", b);
    const realClear = native.clearRecoverySnapshot;
    vi.spyOn(native, "clearRecoverySnapshot").mockImplementationOnce(async (path) => {
      // 保存は成功した。控えを消すのを待つあいだに、外で B と同じ本文が書き直された（mtime は新しい）。
      vi.setSystemTime(Date.now() + 1000);
      externalWrite("/notes/a.md", "B");
      const again = await native.documentRevision("/notes/a.md");
      expect(again.contentHash).toBe(b.contentHash);
      expect(again.modifiedAt).not.toBe(b.modifiedAt);
      await service.handleExternalChange("/notes/a.md", again);
      return realClear(path);
    });

    await service.keepMine();
    await settle();

    // clean だったので黙って読み直す（AC-K-2）。画面が mine のまま、ディスクの B を見逃さない。
    expect((await native.readDocument("/notes/a.md")).content).toBe("B");
    expect(service.session?.text).toBe("B");
    expect(service.session?.saveState).toBe("clean");
  });

  it("conflict から reload すると disk の内容になる", async () => {
    const service = new DocumentService();
    await service.open("/notes/a.md");
    service.edit("mine");
    externalWrite("/notes/a.md", "theirs");
    await service.handleExternalChange("/notes/a.md", await native.documentRevision("/notes/a.md"));

    await service.reloadFromDisk();
    expect(service.session?.text).toBe("theirs");
    expect(service.session?.saveState).toBe("clean");
  });

  it("外部削除で missing になり、内容を保持する", async () => {
    const service = new DocumentService();
    await service.open("/notes/a.md");
    service.edit("unsaved work");
    service.handleExternalDelete("/notes/a.md");

    expect(service.session?.saveState).toBe("missing");
    expect(service.session?.text).toBe("unsaved work");
  });

  it("Rename しても本文と saveState を壊さない", async () => {
    const service = new DocumentService();
    await service.open("/notes/a.md");
    service.edit("body");
    await service.rename("renamed.md");
    await settle();

    expect(service.session?.filename).toBe("renamed.md");
    expect(service.session?.title).toBe("renamed");
    expect(service.session?.text).toBe("body");
  });

  it("文書を切り替える前に保存する", async () => {
    const service = new DocumentService();
    await service.open("/notes/a.md");
    service.edit("edited a");
    await service.open("/notes/b.md");
    await settle();

    expect((await native.readDocument("/notes/a.md")).content).toBe("edited a");
    expect(service.session?.path).toBe("/notes/b.md");
  });

  it("AC-K: IME 未同期入力（markPendingEdit）中は外部変更で自動再読込せず競合にし、取消時は clean に戻る", async () => {
    const service = new DocumentService();
    await service.open("/notes/a.md");
    const original = service.session!.text;
    const loadId = service.store.get().loadId;

    // 1. 変換を Escape 等で取り消して元本文へ戻ったときは dirty を戻し保存しない。
    const saveSpy = vi.spyOn(native, "saveDocument");
    service.markPendingEdit("/notes/a.md", loadId, () => original);
    expect(service.session?.saveState).toBe("dirty");
    service.edit(original);
    expect(service.session?.saveState).toBe("clean");
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DELAY * 2);
    expect(saveSpy).not.toHaveBeenCalled();

    // 2. 未同期入力中に外部変更が届いた場合は自動再読込せず conflict にし、未同期本文を取り込む。
    service.markPendingEdit("/notes/a.md", loadId, () => "未確定の入力");
    externalWrite("/notes/a.md", "外部版");
    await service.handleExternalChange("/notes/a.md", await native.documentRevision("/notes/a.md"));
    expect(service.store.get().loadId).toBe(loadId);
    expect(service.session).toMatchObject({ text: "未確定の入力", saveState: "conflict" });

    // 3. 外部変更の読込（reloadFromDisk）進行中に markPendingEdit が入ったら競合にする。
    await service.reloadFromDisk();
    const loadId2 = service.store.get().loadId;
    externalWrite("/notes/a.md", "外部版2");
    const rev2 = await native.documentRevision("/notes/a.md");
    setFallbackDelay(50);
    const reading = service.handleExternalChange("/notes/a.md", rev2);
    service.markPendingEdit("/notes/a.md", loadId2, () => "読込中に入力した変換中文字");
    await vi.advanceTimersByTimeAsync(50);
    await reading;
    setFallbackDelay(0);
    expect(service.store.get().loadId).toBe(loadId2);
    expect(service.session).toMatchObject({
      text: "読込中に入力した変換中文字",
      saveState: "conflict",
    });
  });

  it("AC-K: 通常編集の先行自動保存が完了した後に変換を取り消しても clean に戻り、外部変更で誤競合しない", async () => {
    const service = new DocumentService();
    await service.open("/notes/a.md");
    const saveSpy = vi.spyOn(native, "saveDocument");
    const loadId = service.store.get().loadId;

    // 1. 通常編集（dirty、自動保存予約中）の直後に変換開始。
    service.edit("先行入力");
    expect(service.session?.saveState).toBe("dirty");
    service.markPendingEdit("/notes/a.md", loadId, () => "先行入力き");

    // 2. 変換中に先行の自動保存（700ms）が完了する。
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DELAY + 50);
    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect((await native.readDocument("/notes/a.md")).content).toBe("先行入力");
    expect(service.session?.saveState).toBe("dirty");

    // 3. 変換を取り消して先行入力へ戻ると、保存済み本文と一致するため clean に戻る。
    service.edit("先行入力");
    expect(service.session?.saveState).toBe("clean");
    await vi.advanceTimersByTimeAsync(2000);
    expect(saveSpy).toHaveBeenCalledTimes(1);

    // 4. 次の外部変更は誤競合せずに正常に再読込される。
    externalWrite("/notes/a.md", "外部更新後\n");
    await service.handleExternalChange("/notes/a.md", await native.documentRevision("/notes/a.md"));
    expect(service.session?.saveState).toBe("clean");
    expect(service.session?.text).toBe("外部更新後\n");
  });

  it.each([
    ["preparing", "外部変更"],
    ["preparing", "外部削除"],
    ["writing", "外部変更"],
    ["writing", "外部削除"],
    ["verifying", "外部変更"],
    ["verifying", "外部削除"],
  ] as const)(
    "未確定書込（%s）中に%sが届いても、flush() は決着まで待ってから返り、原稿を控えに残す",
    async (phase, event) => {
      const service = new DocumentService();
      await service.open("/notes/a.md");
      const original = (await native.readDocument("/notes/a.md")).content;
      service.setAutosave(false);

      let entered!: () => void;
      const inPhase = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });

      const targetText = phase === "preparing" ? "MINE_M_2" : "MINE_M";
      if (phase === "preparing") {
        service.edit("MINE_M");
        await vi.advanceTimersByTimeAsync(4_500);
        service.edit(targetText);
        const realRead = native.readRecoverySnapshot;
        vi.spyOn(native, "readRecoverySnapshot").mockImplementationOnce(async (path) => {
          entered();
          await gate;
          return realRead(path);
        });
      } else if (phase === "writing") {
        service.edit(targetText);
        const realSave = native.saveDocument;
        vi.spyOn(native, "saveDocument").mockImplementationOnce(async (input) => {
          const written = await realSave(input);
          entered();
          await gate;
          return written;
        });
      } else {
        service.edit(targetText);
        const realSave = native.saveDocument;
        const realRevision = native.documentRevision;
        vi.spyOn(native, "saveDocument").mockImplementationOnce(async (input) => {
          const written = await realSave(input);
          vi.setSystemTime(Date.now() + 1000);
          externalWrite("/notes/a.md", original);
          await service.handleExternalChange("/notes/a.md", await realRevision("/notes/a.md"));
          vi.spyOn(native, "documentRevision").mockImplementationOnce(async (path) => {
            entered();
            await gate;
            return realRevision(path);
          });
          return written;
        });
      }

      const saving = service.save();
      try {
        await inPhase;

        vi.setSystemTime(Date.now() + 1000);
        if (event === "外部変更") {
          externalWrite("/notes/a.md", "EXTERNAL_C");
          await service.handleExternalChange("/notes/a.md", await native.documentRevision("/notes/a.md"));
          expect(service.session?.saveState).toBe("conflict");
        } else {
          externalDelete("/notes/a.md");
          service.handleExternalDelete("/notes/a.md");
          expect(service.session?.saveState).toBe("missing");
        }

        let flushed = false;
        const flushing = service.flush().then((ok) => {
          flushed = true;
          return ok;
        });
        await settle();
        expect(flushed).toBe(false);

        release();
        await saving;
        expect(await flushing).toBe(false);
        expect(flushed).toBe(true);
        expect(service.session?.text).toBe(targetText);
        expect(recoveryState().live.map((r) => r.content)).toEqual([targetText]);
        expect(await service.close(service.session!)).toBe(true);
        expect(recoveryState().discarded.at(-1)?.content).toBe(targetText);
        if (event === "外部変更") {
          expect((await native.readDocument("/notes/a.md")).content).toBe("EXTERNAL_C");
        }
      } finally {
        release();
        await saving;
      }
    },
  );
});
