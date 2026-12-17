/**
 * 差分の計算を UI thread の外で行う Worker（ADR-038 §2「差分の計算は UI thread を長く止めない」/ AC-T-13）。
 * 5 MB の文書で約 0.3 秒かかる計算と、1 列の本文の組み立てをここで行う。
 */
import { buildCompareModel, type CompareModel } from "@/domain/document/compare-view";
import { computeConflictDiff } from "@/domain/document/conflict-diff";

export interface CompareJob {
  id: number;
  mine: string;
  theirs: string;
}

export interface CompareJobResult {
  id: number;
  model: CompareModel;
}

export function runCompareJob(job: CompareJob): CompareJobResult {
  return { id: job.id, model: buildCompareModel(computeConflictDiff(job.mine, job.theirs)) };
}

// Worker として読み込まれたときだけ、メッセージを受ける（単体テストでは関数だけを使う）。
const scope = globalThis as unknown as {
  WorkerGlobalScope?: unknown;
  onmessage: ((event: MessageEvent<CompareJob>) => void) | null;
  postMessage: (message: CompareJobResult) => void;
};
if (typeof scope.WorkerGlobalScope !== "undefined") {
  scope.onmessage = (event) => scope.postMessage(runCompareJob(event.data));
}
