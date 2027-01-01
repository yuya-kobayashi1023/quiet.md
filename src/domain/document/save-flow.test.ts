import { describe, expect, it } from "vitest";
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
  sendWrite,
  settleWrite,
  settled,
  takeNotice,
  type PendingWrite,
  type SaveFlow,
} from "./save-flow";
import type { DiskRevision, DocumentSession, SaveState } from "./types";

const rev = (contentHash: string, modifiedAt = 1, size = 1): DiskRevision => ({
  contentHash,
  modifiedAt,
  size,
});
const write: PendingWrite = {
  path: "/a.md",
  loadId: 1,
  op: 1,
  content: "M",
  shown: "自分",
  composed: true,
  resolves: rev("C"),
};
const at = { path: "/a.md", loadId: 1 };
const known = { current: rev("A"), stale: rev("B"), conflict: false, missing: false };

const checking = beginCheck(write);
const backingUp = beginBackup(checking, write);
const preparing = beginWrite(write);
const writing = sendWrite(preparing, write);
const verifying = answerWrite(writing, write, rev("M"));
const done = settled(verifying, write);
const failed = failWrite(writing, write);
const rechecking = beginRecheck(backingUp, write);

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

describe("保存確認と離脱の状態機械（G-063 / ADR-041）", () => {
  it("未確定なのは、照合・退避・準備・書込・確認のあいだだけ。rechecking と failed は書込不可で離脱可", () => {
    const flows: SaveFlow[] = [
      IDLE,
      checking,
      backingUp,
      rechecking,
      preparing,
      writing,
      verifying,
      done,
      failed,
      finishWrite(done, write),
    ];
    expect(flows.map((f) => [f.phase, isUnsettled(f), isNoting(f)])).toEqual([
      ["idle", false, false],
      ["checking", true, true],
      ["backing_up", true, true],
      ["rechecking", false, true],
      ["preparing", true, true],
      ["writing", true, true],
      ["verifying", true, true],
      ["settled", false, false],
      ["failed", false, true],
      ["idle", false, false],
    ]);
  });

  it("rechecking は構造上 preparing / writing へ遷移できない", () => {
    expect(beginPrepare(rechecking, write)).toBe(rechecking);
    expect(sendWrite(rechecking, write)).toBe(rechecking);
    expect(beginBackup(rechecking, write)).toBe(rechecking);
  });

  it.each([
    ["パス", { ...write, path: "/b.md" }],
    ["読込世代", { ...write, loadId: 2 }],
    ["操作 ID", { ...write, op: 2 }],
  ])("%sの違う応答では、どの段階も動かない", (_name, other) => {
    expect(beginBackup(checking, other)).toBe(checking);
    expect(beginPrepare(backingUp, other)).toBe(backingUp);
    expect(beginRecheck(backingUp, other)).toBe(backingUp);
    expect(sendWrite(preparing, other)).toBe(preparing);
    expect(answerWrite(writing, other, rev("X"))).toBe(writing);
    expect(settled(verifying, other)).toBe(verifying);
    expect(failWrite(writing, other)).toBe(writing);
    for (const flow of [checking, backingUp, rechecking, preparing, writing, verifying, done, failed]) {
      expect(finishWrite(flow, other)).toBe(flow);
    }
  });

  it("未確定のあいだは、どの版の通知も覚える", () => {
    for (const flow of [preparing, writing, verifying]) {
      for (const [hash, verdict] of [
        ["A", "hold"],
        ["B", "hold"],
        ["C", "hold"],
        ["X", "external"],
      ] as const) {
        for (const modifiedAt of [1, 2]) {
          const noted = noteNotice(flow, at, rev(hash, modifiedAt), known);
          expect(noted.verdict).toBe(verdict);
          expect(takeNotice(noted.flow, write).notice).toEqual({
            kind: "single",
            revision: rev(hash, modifiedAt),
          });
        }
      }
    }
  });

  it("checking / backing_up / preparing で観測した mismatch（C や B'）は後続の遅延 B 通知で消えず、sendWrite を構造的に阻止する", () => {
    const bPrime = rev("C", 2);
    const exactB = rev("C", 1);
    for (const start of [checking, backingUp, preparing]) {
      const f1 = noteNotice(start, at, bPrime, known).flow;
      expect(f1.phase === "checking" || f1.phase === "backing_up" || f1.phase === "preparing").toBe(true);
      if (f1.phase === "checking" || f1.phase === "backing_up" || f1.phase === "preparing") {
        expect(f1.mismatch).toEqual(bPrime);
      }
      // 後続で完全一致する B 通知が来ても mismatch は消えない。
      const f2 = noteNotice(f1, at, exactB, known).flow;
      if (f2.phase === "checking" || f2.phase === "backing_up" || f2.phase === "preparing") {
        expect(f2.mismatch).toEqual(bPrime);
      }
      // takeNotice で観測窓を空にしても mismatch は消えない。
      const f3 = takeNotice(f2, write).flow;
      if (f3.phase === "checking" || f3.phase === "backing_up" || f3.phase === "preparing") {
        expect(f3.mismatch).toEqual(bPrime);
      }
      // preparing へ進めても sendWrite は writing へ遷移させない。
      const prep = f3.phase === "preparing" ? f3 : beginPrepare(f3, write);
      expect(sendWrite(prep, write)).toBe(prep);
    }
  });

  it("NoticeWindow: 1 照会中の複数版通知（D → 遅延 C）は multiple を維持し、削除後の遅延通知・Created は removed_then_changed を維持する", () => {
    const d = rev("D", 2);
    const c = rev("C", 1);
    // D → 遅延 C でも single に戻らず multiple を維持する。
    const n1 = noteNotice(rechecking, at, d, known).flow;
    expect(takeNotice(n1, write).notice).toEqual({ kind: "single", revision: d });
    const n2 = noteNotice(n1, at, c, known).flow;
    expect(takeNotice(n2, write).notice).toEqual({ kind: "multiple", latest: c });

    // noteDelete → 遅延 C 通知 → Created でも single / multiple に戻らず removed_then_changed を維持する。
    const del = noteDelete(n2, at);
    expect(takeNotice(del, write).notice).toEqual({ kind: "removed" });
    const afterDelChange = noteNotice(del, at, c, { ...known, missing: true });
    expect(afterDelChange.verdict).toBe("hold");
    expect(takeNotice(afterDelChange.flow, write).notice).toEqual({
      kind: "removed_then_changed",
      latest: c,
    });
    const afterDelCreate = noteCreate(del, at, { missing: true });
    expect(afterDelCreate.verdict).toBe("hold");
    expect(takeNotice(afterDelCreate.flow, write).notice).toEqual({
      kind: "removed_then_changed",
      latest: null,
    });
    // 再削除は再び removed に戻す。
    const redel = noteDelete(afterDelChange.flow, at);
    expect(takeNotice(redel, write).notice).toEqual({ kind: "removed" });
  });

  it("known.missing 時の noteNotice は sameText より先に評価され、isNoting 中は hold、settled / idle 中は recheck を返す", () => {
    const missingKnown = { current: rev("A"), stale: rev("B"), conflict: false, missing: true };
    for (const r of [rev("A"), rev("B"), rev("C"), rev("X")]) {
      for (const flow of [checking, backingUp, rechecking, preparing, writing, verifying, failed]) {
        expect(noteNotice(flow, at, r, missingKnown).verdict).toBe("hold");
      }
      for (const flow of [IDLE, done]) {
        expect(noteNotice(flow, at, r, missingKnown).verdict).toBe("recheck");
      }
    }
    expect(noteCreate(IDLE, at, { missing: true }).verdict).toBe("recheck");
    expect(noteCreate(done, at, { missing: true }).verdict).toBe("recheck");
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
    expect(verdict(IDLE, rev("B", 2), true)).toBe("external");
    expect(verdict(IDLE, rev("C"))).toBe("external");
    expect(verdict(done, rev("C"))).toBe("recheck");
    expect(verdict(done, rev("C", 2))).toBe("external");
  });

  it("failWrite は writing 中の削除・保留通知を捨てずに failed へ引き継ぐ（ADR-041 §2.3）", () => {
    const withNotice = noteNotice(writing, at, rev("C"), known).flow;
    const failedWithNotice = failWrite(withNotice, write);
    expect(takeNotice(failedWithNotice, write).notice).toEqual({ kind: "single", revision: rev("C") });

    const withDelete = noteDelete(writing, at);
    const failedWithDelete = failWrite(withDelete, write);
    expect(takeNotice(failedWithDelete, write).notice).toEqual({ kind: "removed" });

    const afterClean = takeNotice(failedWithNotice, write).flow;
    expect(takeNotice(afterClean, write).notice).toEqual(NO_NOTICE);
    expect(takeNotice(noteNotice(afterClean, at, rev("C", 2), known).flow, write).notice).toEqual({
      kind: "single",
      revision: rev("C", 2),
    });
  });

  it("決着: 確かめられて、追記が無いときだけ組み立てた本文を保存済みにする（missing / recreated を含む）", () => {
    const settle = (
      text: string,
      state: SaveState,
      kind: "same" | "changed" | "unknown" | "missing" | "recreated",
      composed = true,
    ) =>
      settleWrite(
        { ...write, composed },
        rev("M"),
        session(text, state),
        kind === "same" || kind === "missing" ? { kind } : { kind, revision: rev("X") },
      );
    expect(settle("自分", "saving", "same")).toEqual({ kind: "saved", text: "M", edited: false });
    expect(settle("追記", "dirty", "same", false)).toEqual({ kind: "saved", text: "追記", edited: true });
    for (const kind of ["changed", "unknown"] as const) {
      expect(settle("自分", "saving", kind)).toMatchObject({ kind: "conflict", text: "M", incoming: rev("X") });
      expect(settle("追記", "dirty", kind)).toMatchObject({ kind: "conflict", text: "追記" });
    }
    expect(settle("追記", "conflict", "same")).toEqual({ kind: "conflict", why: "shown", text: "追記", incoming: rev("M") });
    expect(settle("追記", "dirty", "same")).toMatchObject({ kind: "conflict", why: "edited", incoming: rev("M") });
    expect(settle("自分", "missing", "changed")).toEqual({ kind: "missing", text: "M" });
    expect(settle("追記", "missing", "same")).toEqual({ kind: "missing", text: "追記" });
    expect(settle("自分", "saving", "missing")).toEqual({ kind: "missing", text: "M" });
    expect(settle("自分", "missing", "recreated")).toEqual({
      kind: "conflict",
      why: "changed",
      text: "M",
      incoming: rev("X"),
    });
  });
});
