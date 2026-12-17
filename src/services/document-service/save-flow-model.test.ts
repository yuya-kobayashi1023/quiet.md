/**
 * 保存・競合解消の流れのモデル検査（G-063。PR #117 のレビューで、毎回 1 段ずつ別の順序の隙が見つかったため）。
 *
 * 操作（編集・保存・外部の書き込みと通知・通知の無い書き込み・競合の決定・再読込・閉じる・開く・時間の経過）を
 * 固定シードの乱数で並べ、さらに native の呼び出し（保存・版の読み取り・本文の読み取り・控えの退避と削除）の
 * 前後に「外部の書き込みと通知」「通知の無い書き込み」「読み取りの失敗」「閉じる操作の開始」を差し込む。
 * どの順序でも、操作の区切りごとに次の不変条件を確かめる。
 *
 * - I1 本文を失わない: 利用者が最後に書いた本文（編集、または原本に書けた部分決定の結果）が、
 *   画面の本文・今のディスク・live の控え・退避した控え・ディスクと一致を確かめた保存済みの本文のどれかに残っている
 * - I2 確かめていないのに保存済みと表示しない: clean なら、ディスクは画面の本文と同じ
 *   （通知の無い外部の書き込みのあとと、読み直しに失敗して「古い内容の可能性」を表示したあとは除く）
 * - I3 食い違わない: Editor（App と同じ規則で模擬する）と画面の本文が同じ。clean でも recovered でもないなら、
 *   live の控えも同じ本文
 * - I4 決定（decideConflict）は例外を外へ出さない
 *
 * 決定論的: 乱数は固定シード、時刻は fake timers、待ち時間に依存しない（差し込みは呼び出しの回数で決める）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentService } from "./index";
import * as native from "@/services/native-bridge";
import {
  externalWrite,
  recoveryState,
  resetFallback,
  setFallbackDelay,
} from "@/services/native-bridge/browser-fallback";

const PATH = "/notes/a.md";
const SEEDS = 1000;
const STEPS = 9;

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Api = "saveDocument" | "documentRevision" | "readDocument" | "discardRecoverySnapshot" | "clearRecoverySnapshot";
const APIS: Api[] = ["saveDocument", "documentRevision", "readDocument", "discardRecoverySnapshot", "clearRecoverySnapshot"];
type HookAction = "ext" | "extSilent" | "writeBack" | "fail" | "close";
interface Hook {
  api: Api;
  nth: number;
  phase: "before" | "after";
  action: HookAction;
}
type Op =
  | "edit"
  | "save"
  | "ext"
  | "extSilent"
  | "decideMine"
  | "decideTheirs"
  | "decidePartial"
  | "keepMine"
  | "reload"
  | "close"
  | "open"
  | "tick";
const OPS: Op[] = [
  "edit",
  "edit",
  "save",
  "ext",
  "extSilent",
  "decideMine",
  "decideTheirs",
  "decidePartial",
  "decidePartial",
  "keepMine",
  "reload",
  "close",
  "open",
  "tick",
];

function scenario(seed: number) {
  const r = mulberry32(seed);
  const pick = <T,>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
  // 最初に競合を作ることの多い並びにする（決定の経路を通すため）。
  const ops: Op[] = r() < 0.6 ? ["edit", "ext"] : ["edit"];
  while (ops.length < STEPS) ops.push(pick(OPS));
  const hooks: Hook[] = [];
  const count = 1 + Math.floor(r() * 3);
  for (let i = 0; i < count; i += 1) {
    const api = pick(APIS);
    const action = pick<HookAction>(["ext", "extSilent", "writeBack", "fail", "fail", "close"]);
    hooks.push({ api, nth: Math.floor(r() * 3), phase: action === "fail" ? "before" : pick(["before", "after"] as const), action });
  }
  return { ops, hooks };
}

const real = { ...native };

async function run(seed: number): Promise<string | null> {
  const { ops, hooks } = scenario(seed);
  const trace: string[] = [`seed=${seed} hooks=${JSON.stringify(hooks)}`];
  const service = new DocumentService();
  await service.open(PATH);
  let editor = service.session!.text;
  let loadId = service.store.get().loadId;
  let mustKeep: string | null = null;
  let partial: string | null = null;
  let silent = false;
  let unique = 0;
  const verified = new Set<string>();
  const pending: Promise<unknown>[] = [];
  const counts = new Map<Api, number>();
  let prevDisk = (await real.readDocument(PATH)).content;

  const write = async (content: string, notify: boolean) => {
    vi.setSystemTime(Date.now() + 1000);
    externalWrite(PATH, content);
    if (notify) {
      silent = false;
      // 読み直しに失敗したら、App は「外部の変更を読み込めませんでした。現在の表示は古い内容の可能性があります」の
      // 持続 banner を出す（G-025）。古いかもしれないと表示しているので、I2 の対象から外す。
      await service.handleExternalChange(PATH, await real.documentRevision(PATH)).catch(() => {
        silent = true;
      });
    } else silent = true;
  };
  const runHook = async (hook: Hook) => {
    trace.push(`  hook ${hook.api}#${hook.nth} ${hook.phase} ${hook.action}`);
    if (hook.action === "ext") await write(`外部${++unique}`, true);
    else if (hook.action === "extSilent") await write(`外部${++unique}`, false);
    else if (hook.action === "writeBack") await write(prevDisk, true);
    else if (hook.action === "close") pending.push(service.close().catch(() => false));
  };
  for (const api of APIS) {
    vi.spyOn(native, api).mockImplementation((async (...args: unknown[]) => {
      const n = counts.get(api) ?? 0;
      counts.set(api, n + 1);
      const mine = hooks.filter((h) => h.api === api && h.nth === n);
      if (api === "saveDocument") {
        prevDisk = (await real.readDocument(PATH)).content;
      }
      for (const h of mine.filter((h) => h.phase === "before")) {
        if (h.action === "fail") {
          trace.push(`  hook ${api}#${n} fail`);
          throw new native.NativeError("IO_ERROR");
        }
        await runHook(h);
      }
      const result = await (real[api] as (...a: unknown[]) => Promise<unknown>)(...args);
      const after = mine.filter((h) => h.phase === "after");
      // 部分決定の結果が原本に書けたら、それが利用者の本文になる（書けなかった選択は選び直せばよい）。
      if (api === "saveDocument" && partial != null && (args[0] as { content: string }).content === partial) {
        mustKeep = partial;
      }
      // 保存 command が書けて、応答までに何も割り込まなければ、その本文はディスクと一致を確かめて保存できた
      // （照合つきの書き込み）。あとから外で上書きされても、利用者の本文を失ったことにはしない。
      // 通知の無い上書きはサービスが知りようがないので、書けた時点で保存できたとみなす。
      if (api === "saveDocument" && !after.some((h) => h.action === "ext" || h.action === "writeBack")) {
        verified.add((args[0] as { content: string }).content);
      }
      for (const h of after) await runHook(h);
      return result;
    }) as never);
  }

  const check = async (): Promise<string | null> => {
    await vi.advanceTimersByTimeAsync(5000);
    await Promise.all(pending.splice(0));
    await vi.advanceTimersByTimeAsync(5000);
    const { session, loadId: currentLoad } = service.store.get();
    // Editor は文書を読み直した（loadId が進んだ）ときだけ作り直される（App と同じ）。
    if (session && currentLoad !== loadId) editor = session.text;
    loadId = currentLoad;
    const disk = (await real.readDocument(PATH)).content;
    const recovery = recoveryState();
    const live = recovery.live.filter((s) => s.path === PATH).map((s) => s.content);
    const discarded = recovery.discarded.map((s) => s.content);
    if (session?.saveState === "clean" && disk === session.text) verified.add(session.text);
    const state = `state=${session?.saveState ?? "closed"} text=${JSON.stringify(session?.text)} editor=${JSON.stringify(editor)} disk=${JSON.stringify(disk)} live=${JSON.stringify(live)} mustKeep=${JSON.stringify(mustKeep)}`;
    trace.push(`  -> ${state}`);
    if (mustKeep != null && session?.text !== mustKeep && disk !== mustKeep && !live.includes(mustKeep) && !discarded.includes(mustKeep) && !verified.has(mustKeep)) {
      return "I1 本文を失った";
    }
    if (session?.saveState === "clean" && !silent && disk !== session.text) return "I2 確かめていないのに保存済み";
    if (session && editor !== session.text) return "I3 Editor と画面の本文が食い違う";
    if (session && session.saveState !== "clean" && session.saveState !== "recovered" && live[0] !== session.text) {
      return "I3 控えと画面の本文が食い違う";
    }
    return null;
  };

  for (const op of ops) {
    trace.push(`op ${op}`);
    const session = service.session;
    switch (op) {
      case "edit":
        if (!session) break;
        editor = `自分${++unique}`;
        service.edit(editor);
        mustKeep = editor;
        break;
      case "save":
        await service.save();
        break;
      case "ext":
        await write(`外部${++unique}`, true);
        break;
      case "extSilent":
        await write(`外部${++unique}`, false);
        break;
      case "decideMine":
      case "decideTheirs":
      case "decidePartial": {
        if (session?.saveState !== "conflict") break;
        const compare = await service.openConflictCompare().catch(() => null);
        if (!compare) break;
        partial = op === "decidePartial" ? `${compare.mine}\n部分${++unique}` : null;
        const decision = op === "decideMine" ? "mine" : op === "decideTheirs" ? "theirs" : { content: partial! };
        let decided;
        try {
          decided = await service.decideConflict(compare.revision, decision);
        } catch (error) {
          trace.push(`  threw ${String(error)}`);
          return `I4 decideConflict が例外を外へ出した\n${trace.join("\n")}`;
        }
        trace.push(`  decided ${JSON.stringify(decided)}`);
        // App と同じ: apply が届き、今の本文と同じなら Editor に入れる。
        if (decided.apply != null && service.session?.text === decided.apply) editor = decided.apply;
        if (op === "decideTheirs" && decided.outcome === "resolved") mustKeep = null;
        break;
      }
      case "keepMine":
        await service.keepMine().catch(() => {});
        break;
      case "reload":
        if (session?.saveState !== "conflict") break;
        await service.reloadFromDisk().catch(() => {});
        if (service.session?.saveState === "clean") mustKeep = null;
        break;
      case "close":
        await service.close().catch(() => false);
        break;
      case "open":
        if (session) break;
        if (await service.open(PATH).catch(() => false)) {
          editor = service.session!.text;
          loadId = service.store.get().loadId;
        }
        break;
      case "tick":
        break;
    }
    const broken = await check();
    if (broken) return `${broken}\n${trace.join("\n")}`;
  }
  return null;
}

describe("保存・競合解消の流れのモデル検査（G-063）", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    setFallbackDelay(0);
    resetFallback();
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it(`固定シードの ${SEEDS} 通りの順序で、本文を失わず、確かめずに保存済みとせず、Editor・本文・控えが食い違わない`, async () => {
    const failures: string[] = [];
    for (let seed = 1; seed <= SEEDS; seed += 1) {
      resetFallback();
      vi.restoreAllMocks();
      const broken = await run(seed);
      if (broken) failures.push(broken);
      if (failures.length >= 3) break;
    }
    expect(failures.join("\n\n")).toBe("");
  });
});
