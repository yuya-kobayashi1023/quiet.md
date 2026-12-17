/**
 * 比べる画面の差分を、UI thread を止めずに求める。
 *
 * - 使えるなら Worker で計算する（5 MB で約 0.3 秒。docs/knowledge/conflict-diff-engine.md）
 * - Worker が使えない・失敗したときは、1 フレーム描いてから UI thread で計算する（見出し行を先に出す）
 * - 取り消し（画面を閉じた・入力が変わった）は AbortSignal で受け、結果を捨てる
 */
import type { CompareModel } from "@/domain/document/compare-view";
import type { CompareJob, CompareJobResult } from "./compare-worker";

let worker: Worker | null | undefined;
let nextId = 1;

function getWorker(): Worker | null {
  if (worker !== undefined) return worker;
  try {
    worker =
      typeof Worker === "undefined"
        ? null
        : new Worker(new URL("./compare-worker.ts", import.meta.url), { type: "module", name: "quiet-compare" });
  } catch {
    worker = null;
  }
  return worker;
}

/** 1 フレーム描いてから、次のタスクで計算する。 */
function afterNextPaint(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => setTimeout(resolve, 0));
    else setTimeout(resolve, 0);
  });
}

async function computeOnMainThread(job: CompareJob): Promise<CompareModel> {
  await afterNextPaint();
  const { runCompareJob } = await import("./compare-worker");
  return runCompareJob(job).model;
}

function computeInWorker(target: Worker, job: CompareJob, signal: AbortSignal): Promise<CompareModel> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      target.removeEventListener("message", onMessage);
      target.removeEventListener("error", onError);
      signal.removeEventListener("abort", onAbort);
    };
    const onMessage = (event: MessageEvent<CompareJobResult>) => {
      if (event.data.id !== job.id) return;
      cleanup();
      resolve(event.data.model);
    };
    const onError = (event: Event) => {
      cleanup();
      event.preventDefault();
      reject(new Error("compare worker failed"));
    };
    const onAbort = () => {
      cleanup();
      reject(new DOMException("aborted", "AbortError"));
    };
    target.addEventListener("message", onMessage);
    target.addEventListener("error", onError);
    signal.addEventListener("abort", onAbort);
    target.postMessage(job);
  });
}

export async function computeCompare(mine: string, theirs: string, signal: AbortSignal): Promise<CompareModel> {
  const job: CompareJob = { id: nextId++, mine, theirs };
  const target = getWorker();
  if (target) {
    try {
      return await computeInWorker(target, job, signal);
    } catch (error) {
      if (signal.aborted) throw error;
      // Worker が読めない・落ちたときは、以後は UI thread で計算する。
      target.terminate();
      worker = null;
    }
  }
  const model = await computeOnMainThread(job);
  if (signal.aborted) throw new DOMException("aborted", "AbortError");
  return model;
}
