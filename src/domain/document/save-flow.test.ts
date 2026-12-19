import { describe, expect, it } from "vitest";
import {
  IDLE,
  answerWrite,
  beginWrite,
  failWrite,
  finishWrite,
  isUnsettled,
  noteNotice,
  sendWrite,
  settleWrite,
  settled,
  takeNotice,
  type PendingWrite,
  type SaveFlow,
} from "./save-flow";
import type { DiskRevision, DocumentSession, SaveState } from "./types";

const rev = (contentHash: string, modifiedAt = 1): DiskRevision => ({ contentHash, modifiedAt, size: 1 });
const write: PendingWrite = { path: "/a.md", loadId: 1, op: 1, content: "M", shown: "自分", composed: true, resolves: rev("C") };
const at = { path: "/a.md", loadId: 1 };
const known = { current: rev("A"), stale: rev("B"), conflict: false };

const preparing = beginWrite(write);
const writing = sendWrite(preparing, write);
const verifying = answerWrite(writing, write, rev("M"));
const done = settled(verifying, write);
const failed = failWrite(writing, write);

const session = (text: string, saveState: SaveState): DocumentSession => ({
  path: "/a.md",
  filename: "a.md",
  title: "a",
  text,
  hasBom: false,
  lineEnding: "lf",
  revision: rev("A"),
  saveState,
  problem: null,
});

describe("保存確認と離脱の状態機械（G-063）", () => {
  it("未確定なのは、書き始めてから決着するまで", () => {
    const flows: SaveFlow[] = [IDLE, preparing, writing, verifying, done, failed, finishWrite(done, write)];
    expect(flows.map((f) => [f.phase, isUnsettled(f)])).toEqual([
      ["idle", false],
      ["preparing", true],
      ["writing", true],
      ["verifying", true],
      ["settled", false],
      ["failed", false],
      ["idle", false],
    ]);
  });

  it.each([
    ["パス", { ...write, path: "/b.md" }],
    ["読込世代", { ...write, loadId: 2 }],
    ["操作 ID", { ...write, op: 2 }],
  ])("%sの違う応答では、どの段階も動かない", (_name, other) => {
    expect(sendWrite(preparing, other)).toBe(preparing);
    expect(answerWrite(writing, other, rev("X"))).toBe(writing);
    expect(settled(verifying, other)).toBe(verifying);
    expect(failWrite(writing, other)).toBe(writing);
    for (const flow of [preparing, writing, verifying, done, failed]) expect(finishWrite(flow, other)).toBe(flow);
  });

  it("未確定のあいだは、どの版の通知も覚える。知らない本文だけをすぐ競合として出す", () => {
    for (const flow of [preparing, writing, verifying]) {
      for (const [hash, verdict] of [["A", "hold"], ["B", "hold"], ["C", "hold"], ["X", "external"]] as const) {
        // 同じ版（mtime まで同じ）でも別の版でも、書込の前後は区別できない。
        for (const modifiedAt of [1, 2]) {
          const noted = noteNotice(flow, at, rev(hash, modifiedAt), known);
          expect(noted.verdict).toBe(verdict);
          expect(takeNotice(noted.flow, write).notice).toEqual(rev(hash, modifiedAt));
        }
      }
    }
  });

  it("別の読込世代の通知は、書込に結び付けない", () => {
    const noted = noteNotice(writing, { path: "/a.md", loadId: 2 }, rev("C"), known);
    expect(noted.flow).toBe(writing);
    expect(noted.verdict).toBe("external");
  });

  it("書込の外では、知っている版だけを無視し、上書きした B そのものは聞き直す", () => {
    const verdict = (flow: SaveFlow, revision: DiskRevision, conflict = false) =>
      noteNotice(flow, at, revision, { ...known, conflict }).verdict;
    expect(verdict(IDLE, rev("A", 2))).toBe("ignore");
    expect(verdict(IDLE, rev("B", 2))).toBe("ignore");
    // 競合になったら、古い控えを開いたときの版への書き戻しも、知らせた版からの変化。
    expect(verdict(IDLE, rev("B", 2), true)).toBe("external");
    expect(verdict(IDLE, rev("C"))).toBe("external");
    expect(verdict(done, rev("C"))).toBe("recheck");
    expect(verdict(done, rev("C", 2))).toBe("external");
  });

  it("失敗の応答までに届いた通知は捨て、そのあとに届いた通知は覚える", () => {
    const flow = failWrite(noteNotice(writing, at, rev("C"), known).flow, write);
    expect(takeNotice(flow, write).notice).toBeNull();
    expect(takeNotice(noteNotice(flow, at, rev("C", 2), known).flow, write).notice).toEqual(rev("C", 2));
  });

  it("決着: 確かめられて、追記が無いときだけ組み立てた本文を保存済みにする", () => {
    const settle = (text: string, state: SaveState, kind: "same" | "changed" | "unknown", composed = true) =>
      settleWrite({ ...write, composed }, rev("M"), session(text, state), kind === "same" ? { kind } : { kind, revision: rev("X") });
    expect(settle("自分", "saving", "same")).toEqual({ kind: "saved", text: "M", edited: false });
    expect(settle("追記", "dirty", "same", false)).toEqual({ kind: "saved", text: "追記", edited: true });
    for (const kind of ["changed", "unknown"] as const) {
      expect(settle("自分", "saving", kind)).toMatchObject({ kind: "conflict", text: "M", incoming: rev("X") });
      expect(settle("追記", "dirty", kind)).toMatchObject({ kind: "conflict", text: "追記" });
    }
    // 外で変わって元に戻り、書込は成功した。競合のまま、今の原本（書いた版）を知らせる。
    expect(settle("追記", "conflict", "same")).toEqual({ kind: "conflict", why: "shown", text: "追記", incoming: rev("M") });
    expect(settle("追記", "dirty", "same")).toMatchObject({ kind: "conflict", why: "edited", incoming: rev("M") });
    expect(settle("自分", "missing", "changed")).toEqual({ kind: "missing", text: "M" });
    expect(settle("追記", "missing", "same")).toEqual({ kind: "missing", text: "追記" });
  });
});
