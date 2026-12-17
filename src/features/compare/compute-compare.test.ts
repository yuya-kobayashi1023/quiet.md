import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LINE_MINE, LINE_THEIRS, type CompareModel } from "@/domain/document/compare-view";
import type { CompareJob, CompareJobResult } from "./compare-worker";

const SAMPLE_MODEL: CompareModel = {
  text: "a\nb",
  kinds: [LINE_MINE, LINE_THEIRS],
  hunkLines: [0],
  marks: [],
  folds: [],
  count: 1,
  precise: true,
};

class FakeWorker {
  static instances: FakeWorker[] = [];
  readonly url: string;
  readonly options: WorkerOptions | undefined;
  readonly posted: CompareJob[] = [];
  terminated = false;
  private listeners = new Map<string, Set<EventListener>>();

  constructor(url: string | URL, options?: WorkerOptions) {
    this.url = String(url);
    this.options = options;
    FakeWorker.instances.push(this);
  }

  addEventListener(type: string, listener: EventListener): void {
    const set = this.listeners.get(type) ?? new Set<EventListener>();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: EventListener): void {
    this.listeners.get(type)?.delete(listener);
  }

  postMessage(job: CompareJob): void {
    this.posted.push(job);
  }

  terminate(): void {
    this.terminated = true;
  }

  emitResult(result: CompareJobResult): void {
    for (const listener of [...(this.listeners.get("message") ?? [])]) {
      listener({ data: result } as MessageEvent<CompareJobResult>);
    }
  }

  emitError(): void {
    for (const listener of [...(this.listeners.get("error") ?? [])]) {
      listener({ preventDefault() {} } as Event);
    }
  }
}

beforeEach(() => {
  FakeWorker.instances = [];
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.doUnmock("./compare-worker");
});

describe("AC-T-13: 差分計算の Worker 実行とキャンセル（computeCompare）", () => {
  it("Worker が使える環境では module Worker へ委譲し、メインスレッドで runCompareJob を呼ばない", async () => {
    const mainThreadRun = vi.fn();
    vi.doMock("./compare-worker", () => ({ runCompareJob: mainThreadRun }));
    vi.stubGlobal("Worker", FakeWorker);

    const { computeCompare } = await import("./compute-compare");
    const abort = new AbortController();
    const pending = computeCompare("a", "b", abort.signal);
    // 1 マイクロタスク後に Worker が生成され、postMessage が呼ばれる。
    await Promise.resolve();

    expect(FakeWorker.instances).toHaveLength(1);
    const worker = FakeWorker.instances[0]!;
    expect(worker.url).toContain("compare-worker.ts");
    expect(worker.options).toMatchObject({ type: "module" });
    expect(worker.posted).toHaveLength(1);
    expect(worker.posted[0]).toMatchObject({ mine: "a", theirs: "b" });
    expect(mainThreadRun).not.toHaveBeenCalled();

    worker.emitResult({ id: worker.posted[0]!.id, model: SAMPLE_MODEL });
    await expect(pending).resolves.toEqual(SAMPLE_MODEL);
    expect(worker.terminated).toBe(false);
    expect(mainThreadRun).not.toHaveBeenCalled();
  });

  it("同一ターン内の同期 abort（React StrictMode の付け直し）では postMessage を二重に送らない", async () => {
    vi.stubGlobal("Worker", FakeWorker);
    const { computeCompare } = await import("./compute-compare");

    const firstAbort = new AbortController();
    const secondAbort = new AbortController();
    const first = computeCompare("5MB-mine", "5MB-theirs", firstAbort.signal);
    firstAbort.abort();
    const second = computeCompare("5MB-mine", "5MB-theirs", secondAbort.signal);

    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    expect(FakeWorker.instances).toHaveLength(1);
    const worker = FakeWorker.instances[0]!;
    expect(worker.posted).toHaveLength(1);

    worker.emitResult({ id: worker.posted[0]!.id, model: SAMPLE_MODEL });
    await expect(second).resolves.toEqual(SAMPLE_MODEL);
  });

  it("計算中に abort すると実行中の Worker を terminate し、次回は新しい Worker で計算する（メインスレッドへ退行しない）", async () => {
    vi.stubGlobal("Worker", FakeWorker);
    const { computeCompare } = await import("./compute-compare");

    const firstAbort = new AbortController();
    const first = computeCompare("a", "b", firstAbort.signal);
    await Promise.resolve();
    expect(FakeWorker.instances).toHaveLength(1);
    const firstWorker = FakeWorker.instances[0]!;
    expect(firstWorker.posted).toHaveLength(1);

    firstAbort.abort();
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    expect(firstWorker.terminated).toBe(true);

    // 2 回目は新しい Worker を起動して計算できる（null 固定でメインスレッドへ落ちない）。
    const secondAbort = new AbortController();
    const second = computeCompare("c", "d", secondAbort.signal);
    await Promise.resolve();
    expect(FakeWorker.instances).toHaveLength(2);
    const secondWorker = FakeWorker.instances[1]!;
    expect(secondWorker.terminated).toBe(false);
    expect(secondWorker.posted).toHaveLength(1);

    secondWorker.emitResult({ id: secondWorker.posted[0]!.id, model: SAMPLE_MODEL });
    await expect(second).resolves.toEqual(SAMPLE_MODEL);
  });

  it("Worker がエラーで落ちたときだけメインスレッドへフォールバックする", async () => {
    vi.stubGlobal("Worker", FakeWorker);
    const { computeCompare } = await import("./compute-compare");

    const abort = new AbortController();
    const pending = computeCompare("a", "b", abort.signal);
    await Promise.resolve();
    const worker = FakeWorker.instances[0]!;
    worker.emitError();

    const model = await pending;
    expect(worker.terminated).toBe(true);
    expect(model.count).toBe(1);
    expect(model.text).toBe("a\nb");
  });
});
