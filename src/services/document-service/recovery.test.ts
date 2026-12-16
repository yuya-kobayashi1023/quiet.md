/**
 * Crash recovery（U-014 / ADR-034 / acceptance-criteria.md O）。
 *
 * 前回クラッシュしたときの snapshot は `seedRecovery` で模す。Rust 側の
 * snapshot の書き込み・退避そのものは `src-tauri/src/settings/mod.rs` のテストが見る。
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { AUTOSAVE_DELAY, DocumentService } from "./index";
import {
  externalWrite,
  recoveryState,
  resetFallback,
  seedRecovery,
  setFallbackDelay,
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
