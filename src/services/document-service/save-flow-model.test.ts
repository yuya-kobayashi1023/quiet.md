/**
 * 保存・競合解消の流れのモデル検査（G-063。PR #117 のレビューで、毎回 1 段ずつ別の順序の隙が見つかったため）。
 *
 * 操作を固定シードの乱数で並べ、さらにネイティブの呼び出しの前後に割り込みを差し込む。どの順序でも、
 * 操作の区切りごとに不変条件を確かめる。差し込める種類（PR #117 の返信の表と同じ）:
 *
 * - 外部の通知: 別の本文への変更 / 同じ本文の書き直し（mtime だけ新しい）/ 書き込み直前の本文への書き戻し /
 *   文書を開いたときの原本への書き戻し（古い控えを開いたとき、直前の外部の版とも基準の版とも違う）/
 *   通知の無い変更 / 削除（removed）/ 名前の変更（removed。新しい名前の created はサービスに届かない）/
 *   削除してすぐ作り直し（removed だけが届き、created はサービスに届かない）/ 別のファイルの変更
 * - ネイティブの呼び出し（open・読み込み・再読み込み・比べる画面の読み込みは readDocument、書き込みと履歴への記録は
 *   saveDocument、古い控えの退避は backupExternalRevision、再照合は documentRevision、控えは write / read / discard /
 *   clear RecoverySnapshot）の、前の失敗（何もせずに失敗）・中の失敗（実際には書けた・読めたのに失敗を返す）・
 *   前後の外部の通知・閉じる操作の開始
 * - 操作: 編集・保存・時間の経過（autosave と定期の控え）・上の外部の通知のすべて・比べる画面を開く・決定
 *   （すべて自分 / すべて外部 / 部分）・banner の「自分の変更を残す」と再読込・閉じる操作の開始と完了・閉じる・
 *   破棄して閉じる・開く・落ちて起動し直す・復元した控えで続ける / 捨てる。最初の open もフックの下で行う
 *
 * 並べ方は 4 つ。
 * (1) 固定シードの乱数で、操作と差し込み（1〜3 個）を並べる。
 * (2) 主な流れ（FLOWS）の全ネイティブ呼び出しの前後に、外部の通知の全種類と閉じる操作 × 呼び出しの失敗の全種類を
 *     2 つ組で総当たりする。
 * (3) 書き込み・照合・読み込み・退避が実際に済んでから応答が届くまでのあいだに、通知と利用者の操作（追記・離脱の要求・
 *     確認画面・破棄の確定・再読込・別の文書を開く）を 3 つ組で総当たりする。操作は始めるだけで待たない。
 * (2) と (3) は、組み合わせが実際に起きたことも確かめる（起きなければ失敗する）。
 *
 * (4) 比べる画面の読み込みの応答を待つあいだに、追記・末尾の削除・その取り消し・定期の控え・外部の変更を 4 つ組で
 *     総当たりする（同じ本文に戻る順序。追記だけでは本文が毎回違い、見つけられない）。
 *
 * 入れていないもの: サービスの rename()、自動保存オフ、未同期の IME 入力（pendingEdit）、移った先の文書での編集、
 * 複数の窓、(2) で 3 つ以上重なる失敗。
 *
 * 不変条件:
 * - I1 本文を失わない: 利用者が最後に書いた本文（編集、または原本に書けた部分決定の結果）が、画面の本文・今のディスク・
 *   live の控え・退避した控え・確かめて保存できた本文のどれかにある。外部の版を選んで解決したときは、先に自分の本文が
 *   退避されている
 * - I2 確かめていないのに保存済みとしない: clean なら、ディスクに原本があり、画面の本文と同じ
 *   （通知の無い外部の書き込みのあとと、読み直しに失敗して「古い内容の可能性」の banner が出ているあいだは除く。
 *   前者は、サービスがその文書のディスクを読む・書くのどれかに成功した時点で解除する。後者は App と同じ条件で消える）
 * - I3 食い違わない: Editor（App と同じ規則で模擬する）と画面の本文が同じ（毎手と、入力する瞬間に、時間を進めずに確かめる）。
 *   時間を進めたあと、clean でも recovered でもなく、画面の本文が利用者の書いたまだ確かめていない本文なら live の控えも同じ（控えの書き込みに失敗したあとは、
 *   次に時間を進めて書き直せるまで除く。失敗は持続 banner で伝わる）
 * - I7 書けたが画面に出ていない本文を捨てない: 部分決定が書けたら、画面に出るか控え（live・discarded）に残る。
 *   原本にあるだけでは数えない（次の外部変更で消える）。控えの書き込みに失敗したあとは、残せるまで競合・削除を終えない
 * - I8 どこで停止しても原稿を失わない: 今の画面の原稿がいちど live の控えに入ったら、保存できるまで、
 *   すべてのネイティブの呼び出しの直前・直後で live（か原本）にある。利用者が捨てると選んだ本文だけは、退避にあればよい。停止すると、その瞬間の控えだけが残る
 * - I4 決定は例外を外へ出さない
 * - I6 先に始めた open が、あとから開いた文書の表示を切り替えない
 * - I5 比べる画面からの決定は、開いたときの外部の版 B に対してだけ書く（履歴に残す保存の照合先が B）
 *
 * 例外（silent・stored・verified）は検査を弱める。例外どうしが重なって見逃しができないことは、既知の誤りを
 * わざと入れたサービスを同じ順序で動かし、どれも検出されることで確かめる（下の「モデルが見逃さない」）。
 *
 * 決定論的: 乱数は固定シード、時刻は fake timers、差し込みは呼び出しの回数で決め、待ち時間に依存しない。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentService, type ConflictCompare } from "./index";
import * as native from "@/services/native-bridge";
import type { DiskRevision, DocumentSession } from "@/domain/document/types";
import {
  externalDelete,
  externalRename,
  externalWrite,
  recoveryState,
  resetFallback,
  setFallbackDelay,
} from "@/services/native-bridge/browser-fallback";

const PATH = "/notes/a.md";
const OTHER = "/notes/b.md";
const RENAMED = "/notes/a-renamed.md";
const SEEDS = 2000;
const STEPS = 10;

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

const APIS = [
  "readDocument",
  "saveDocument",
  "documentRevision",
  "backupExternalRevision",
  "writeRecoverySnapshot",
  "readRecoverySnapshot",
  "discardRecoverySnapshot",
  "setAsideBody",
  "clearRecoverySnapshot",
] as const;
type Api = (typeof APIS)[number];
const NOTICES = ["change", "same", "writeBack", "restore", "silent", "remove", "rename", "recreate", "other"] as const;
type Notice = (typeof NOTICES)[number];
/** 応答を待つあいだの利用者の操作。始めるだけで待たず、進めるだけ進めてから応答を返す。 */
const USERS = ["edit", "close", "ask", "confirm", "reload", "openOther"] as const;
type User = (typeof USERS)[number];
/**
 * 同じ本文に戻る編集（末尾の削除と、その取り消し）と、応答を待つあいだの定期の控え。追記は毎回違う本文になるので、
 * 「本文が前と同じなら控えも同じ」という取り違えを見つけられない（PR #117 の 182ac13 への独立レビュー P1）。
 */
const REVERTS = ["erase", "undo", "period"] as const;
type Revert = (typeof REVERTS)[number];
type HookAction = Notice | User | Revert | "failBefore" | "failAfter";
interface Hook {
  /** 省くと、種類に関わらず nth 番目のネイティブの呼び出し（総当たりで使う）。 */
  api?: Api;
  nth: number;
  phase: "before" | "after";
  action: HookAction;
}
type Op =
  | "edit"
  | "save"
  | "tick"
  | `notice:${Notice}`
  | "compare"
  | "decideMine"
  | "decideTheirs"
  | "decidePartial"
  | "keepMine"
  | "reload"
  | "ask"
  | "confirm"
  | "openOther"
  | "closeStart"
  | "closeWait"
  | "close"
  | "discardClose"
  | "open"
  | "restart"
  | "acceptRecovered"
  | "discardRecovered";
const OPS: Op[] = [
  "edit",
  "edit",
  "edit",
  "save",
  "tick",
  "tick",
  ...NOTICES.map((n) => `notice:${n}` as const),
  "notice:change",
  "compare",
  "decideMine",
  "decideTheirs",
  "decidePartial",
  "decidePartial",
  "keepMine",
  "reload",
  "ask",
  "confirm",
  "openOther",
  "closeStart",
  "closeWait",
  "close",
  "discardClose",
  "open",
  "open",
  "restart",
  "acceptRecovered",
  "discardRecovered",
];

interface Scenario {
  ops: Op[];
  hooks: Hook[];
}

function scenario(seed: number): Scenario {
  const r = mulberry32(seed);
  const pick = <T,>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
  // 競合を作ることの多い並びから始める（決定の経路を通すため）。
  const ops: Op[] = r() < 0.6 ? ["edit", "notice:change"] : [];
  while (ops.length < STEPS) ops.push(pick(OPS));
  const hooks: Hook[] = [];
  const count = 1 + Math.floor(r() * 3);
  for (let i = 0; i < count; i += 1) {
    const action = pick<HookAction>([...NOTICES, "failBefore", "failBefore", "failAfter", "failAfter", ...USERS]);
    const phase = action === "failBefore" ? "before" : action === "failAfter" ? "after" : pick(["before", "after"] as const);
    hooks.push({ api: pick(APIS), nth: Math.floor(r() * 4), phase, action });
  }
  return { ops, hooks };
}

/** 原本より古い控えを復元して続け、保存で競合になるまで（#76）。 */
const STALE_CONFLICT: Op[] = ["edit", "notice:change", "tick", "restart", "acceptRecovered", "save"];

/** 総当たりに使う主な流れ。すべてのネイティブの呼び出しがどれかに現れる。 */
const FLOWS: Record<string, Op[]> = {
  保存: ["edit", "save", "tick", "edit", "tick"],
  きれいなままの外部変更: ["notice:change", "tick", "close", "open"],
  自分の変更を残す: ["edit", "notice:change", "tick", "keepMine", "tick"],
  比べてすべて自分: ["edit", "notice:change", "compare", "decideMine", "tick"],
  比べてすべて外部: ["edit", "notice:change", "compare", "decideTheirs", "tick"],
  // 先に時間を進め、編集で始まった定期の控えが済んだあとに決める（控えの書き直しが自分で予約されるか）。
  比べて部分: ["edit", "notice:change", "tick", "compare", "decidePartial", "tick"],
  再読込: ["edit", "notice:change", "reload", "tick"],
  古い控えを残す: ["edit", "notice:change", "tick", "restart", "acceptRecovered", "save", "keepMine", "tick"],
  開き直す: ["close", "open", "edit", "tick", "openOther", "open"],
  破棄して閉じる: ["edit", "notice:change", "discardClose", "open", "tick"],
  消えたあとで決める: ["edit", "notice:change", "compare", "notice:remove", "decidePartial", "save", "discardClose", "open"],
  古い控えから部分: [...STALE_CONFLICT, "notice:change", "compare", "decidePartial", "tick"],
  控えを捨てる: ["edit", "notice:change", "tick", "restart", "discardRecovered", "tick"],
};

const real = { ...native };

/** 実際に起きた差し込みと操作（到達範囲。下のテストで、表の組み合わせがすべて起きていることを確かめる）。 */
const reached = new Set<string>();
const diskOf = async (path: string) => (await real.readDocument(path).catch(() => null))?.content ?? null;

interface RunResult {
  broken: string | null;
  calls: number;
  perApi: Map<Api, number>;
}
const reachedCalls = (result: RunResult, api: Api) => result.perApi.get(api) ?? 0;

async function run(name: string, { ops, hooks }: Scenario, create = () => new DocumentService()): Promise<RunResult> {
  // 前の試行のサービスに残った時計が、この試行の控えに書かないようにする。
  vi.clearAllTimers();
  resetFallback();
  vi.restoreAllMocks();
  const trace: string[] = [`${name} hooks=${JSON.stringify(hooks)}`];
  /** この順序で実際に起きた差し込み。 */
  const fired = { notices: new Set<string>(), failures: new Set<string>() };
  let calls = 0;
  const counts = new Map<Api, number>();
  const broken = await walk({ ops, hooks }, trace, fired, counts, () => calls++, create);
  for (const n of fired.notices) for (const f of fired.failures) reached.add(`pair ${n} x ${f}`);
  return { broken, calls, perApi: counts };
}

async function walk(
  { ops, hooks }: Scenario,
  trace: string[],
  fired: { notices: Set<string>; failures: Set<string> },
  counts: Map<Api, number>,
  nextCall: () => number,
  create: () => DocumentService,
): Promise<string | null> {
  let service = create();
  let editor: string | null = null;
  let loadId = -1;
  let mustKeep: string | null = null;
  let partial: string | null = null;
  let compare: ConflictCompare | null = null;
  let deciding: DiskRevision | null = null;
  let silent = false;
  // App が「現在の表示は古い内容の可能性があります」の持続 banner を出している。App と同じく、通知の扱いが
  // 失敗したら出し、成功したら消す（G-025）。
  let warned = false;
  let snapshotFailed = false;
  // 退避（控えの書き込みか discarded への移動）に失敗した。時間を進めてやり直せるまで。
  let keepFailed = false;
  // 時間を進めているあいだに入力した。その入力の控えは次の周期で書かれる。
  let fresh = false;
  let unique = 0;
  // 画面の外（ディスク・控え）に一度でも残った本文。落ちたときに守る対象（控えの周期の前の入力は U-014 が許す窓）。
  const stored = new Set<string>();
  const verified = new Set<string>();
  const pending: Promise<unknown>[] = [];
  // live の控えに入ったことのある、今の画面の原稿（I8）。
  let held: string | null = null;
  // 利用者が捨てると選んだ本文。live から退避へ 1 回の移動で移す（ADR-035）ので、退避にあれば live に無くてよい。
  // 取り消しになったら live に書き直す。
  const offered = new Set<string>();
  const guardLive = async (where: string) => {
    const disk = await diskOf(PATH);
    const session = service.session;
    const recovery = recoveryState();
    const live = recovery.live.find((s) => s.path === PATH)?.content;
    const movedByUser = held != null && offered.has(held) && recovery.discarded.some((s) => s.content === held);
    if (session?.path !== PATH || session.saveState === "clean") held = null;
    else if (live === session.text) held = live;
    // 確かめて保存できた本文が、控えを消している最中に外で消された。消す前には知りようがない（直後に書き直す）。
    else if (held === session.text && disk !== held && !movedByUser && !verified.has(held)) broken ??= `I8 ここで停止すると、控えにあった原稿を失う（${where}）`;
  };
  // 確認画面に出した版。離脱の要求（ask）と確認（confirm）は別の操作で、あいだに何でも起きうる。
  let asked: DocumentSession | null = null;
  // 最後に開こうとした文書。先に始めた open が、あとから表示を切り替えない。
  let wanted = PATH;
  let prevDisk: string | null = await diskOf(PATH);
  // 文書を開いたときにサービスが読んだ原本。
  let openedDisk: string | null = null;
  // 部分決定で書けたのに、まだ画面に出ていない本文。利用者が決めた本文なので、追記とは別に守る。
  let unseen: string | null = null;
  // 書こうとしている部分決定。追記があっても（partial は追記に譲る）、書けたら未表示の本文として守る。
  let decidedBody: string | null = null;
  let unseenKept = false;
  let broken: string | null = null;

  /** 外部の通知を起こす。原本が無いなどで何も起きなかったら false（網羅に数えない）。 */
  const notice = async (kind: Notice): Promise<boolean> => {
    vi.setSystemTime(Date.now() + 1000);
    const notifyChange = async (path: string) => {
      const revision = await real.documentRevision(path).catch(() => null);
      if (!revision) return;
      const failed = await service.handleExternalChange(path, revision).then(
        () => false,
        () => true,
      );
      if (path === PATH) warned = failed;
    };
    const disk = await diskOf(PATH);
    switch (kind) {
      case "change":
        externalWrite(PATH, `外部${++unique}`);
        await notifyChange(PATH);
        return true;
      case "same":
        if (disk == null) return false;
        externalWrite(PATH, disk);
        await notifyChange(PATH);
        return true;
      case "writeBack":
        if (prevDisk == null) return false;
        externalWrite(PATH, prevDisk);
        await notifyChange(PATH);
        return true;
      case "restore":
        if (openedDisk == null) return false;
        externalWrite(PATH, openedDisk);
        await notifyChange(PATH);
        return true;
      case "silent":
        externalWrite(PATH, `外部${++unique}`);
        silent = true;
        return true;
      case "remove":
        if (!externalDelete(PATH)) return false;
        service.handleExternalDelete(PATH);
        return true;
      case "rename":
        if (disk == null) return false;
        externalRename(PATH, RENAMED);
        service.handleExternalDelete(PATH);
        return true;
      case "recreate":
        // ADR-041: App.tsx が Created 単独通知を DocumentService.handleExternalCreate へ転送する。
        if (externalDelete(PATH)) service.handleExternalDelete(PATH);
        externalWrite(PATH, `外部${++unique}`);
        await service.handleExternalCreate(PATH).catch(() => {});
        return true;
      case "other":
        externalWrite(OTHER, `別${++unique}`);
        await notifyChange(OTHER);
        return true;
    }
  };
  /** 進められるだけ進める（時刻は進めない）。 */
  const flush = async () => {
    for (let i = 0; i < 60; i += 1) await Promise.resolve();
  };
  const watch = () => {
    let shown: string | null = null;
    loadId = -1;
    service.store.subscribe(() => {
      const { session, loadId: currentLoad } = service.store.get();
      // Editor は文書を読み直した（loadId が進んだ）ときだけ作り直される（App と同じ）。
      if (!session) editor = null;
      else if (currentLoad !== loadId) {
        editor = session.text;
        loadId = currentLoad;
      }
      const path = session?.path ?? null;
      if (path != null && path !== shown && path !== wanted) broken ??= "I6 古い open が表示文書を切り替えた";
      shown = path;
    });
  };
  watch();
  /** 利用者が今の本文を捨てる操作（破棄して閉じる・再読込）。捨てたなら、その本文だけが退避される。 */
  const giveUp = async (text: string, operation: () => Promise<boolean>) => {
    offered.add(text);
    if (!(await operation().catch(() => false))) return;
    if (mustKeep !== text) return;
    if (!recoveryState().discarded.some((s) => s.content === text) && !verified.has(text)) broken ??= "I1 退避せずに捨てた";
    mustKeep = null;
  };
  /** 削除する前の本文。取り消すと戻る。 */
  const erased: string[] = [];
  const type = () => {
    if (service.session?.path !== PATH) return false;
    // 利用者は画面に見えている本文に足す。決着した本文と Editor が食い違っているあいだに入力できたら、
    // その入力は決着した本文を上書きする（PR #117 の f198554 への独立レビュー P1）。
    if (editor !== service.session.text) broken ??= "I3 決着した本文と食い違う Editor に入力できた";
    editor = `${editor}+自分${++unique}`;
    service.edit(editor);
    mustKeep = editor;
    fresh = true;
    // 追記があれば、あとで書けた部分決定の結果より追記を優先する。
    partial = null;
    return true;
  };
  const revert = async (action: Revert): Promise<boolean> => {
    if (action === "period") {
      await vi.advanceTimersByTimeAsync(4500);
      return true;
    }
    if (service.session?.path !== PATH) return false;
    if (action === "erase") {
      if (!editor) return false;
      erased.push(editor);
      editor = editor.slice(0, -1);
    } else {
      const back = erased.pop();
      if (back == null) return false;
      editor = back;
    }
    service.edit(editor);
    mustKeep = editor;
    fresh = true;
    partial = null;
    return true;
  };
  const user = (action: User): boolean => {
    const session = service.session;
    switch (action) {
      case "edit":
        return type();
      case "close":
        pending.push(service.close().catch(() => false));
        return true;
      case "ask":
        if (session?.path !== PATH || !session.problem || session.saveState === "recovered") return false;
        asked = session;
        return true;
      case "confirm": {
        const target = asked;
        asked = null;
        if (!target) return false;
        pending.push(giveUp(target.text, () => service.close(target)));
        return true;
      }
      case "reload": {
        if (session?.path !== PATH || session.saveState !== "conflict") return false;
        const load = service.store.get().loadId;
        pending.push(
          giveUp(session.text, async () => {
            await service.reloadFromDisk();
            return service.store.get().loadId !== load && service.session?.saveState === "clean";
          }),
        );
        return true;
      }
      case "openOther":
        wanted = OTHER;
        pending.push(service.open(OTHER).catch(() => false));
        return true;
    }
  };
  const runHook = async (hook: Hook, api: Api, n: number) => {
    trace.push(`  hook ${api}#${n} ${hook.phase} ${hook.action}`);
    if (hook.action === "failBefore" || hook.action === "failAfter") return;
    if ((USERS as readonly string[]).includes(hook.action)) {
      if (!user(hook.action as User)) return;
      await flush();
    } else if ((REVERTS as readonly string[]).includes(hook.action)) {
      if (!(await revert(hook.action as Revert))) return;
      await flush();
    } else if (!(await notice(hook.action as Notice))) return;
    reached.add(`hook ${api} ${hook.phase} ${hook.action}`);
    fired.notices.add(hook.action);
  };
  for (const api of APIS) {
    vi.spyOn(native, api).mockImplementation((async (...args: unknown[]) => {
      const n = counts.get(api) ?? 0;
      counts.set(api, n + 1);
      const all = nextCall();
      const mine = hooks.filter((h) => (h.api ? h.api === api && h.nth === n : h.nth === all));
      if (api === "saveDocument") {
        prevDisk = await diskOf(PATH);
        const input = args[0] as { expectedRevision: DiskRevision | null; keepExternal?: boolean };
        if (deciding && input.keepExternal && input.expectedRevision?.contentHash !== deciding.contentHash) {
          broken ??= "I5 比べる画面からの決定が B 以外に対して書こうとした";
        }
      }
      for (const h of mine.filter((h) => h.phase === "before")) {
        if (h.action === "failBefore") {
          trace.push(`  hook ${api}#${n} failBefore`);
          reached.add(`hook ${api} before failBefore`);
          fired.failures.add(`${api} before`);
          if (api === "writeRecoverySnapshot") snapshotFailed = true;
          if (api === "setAsideBody") keepFailed = true;
          throw new native.NativeError("IO_ERROR");
        }
        await runHook(h, api, n);
      }
      await guardLive(`${api}#${n} の直前`);
      const result = await (real[api] as (...a: unknown[]) => Promise<unknown>)(...args);
      await guardLive(`${api}#${n} の直後`);
      const after = mine.filter((h) => h.phase === "after");
      // サービスが今のディスクを読めた・書けた。それまでの「知りようがない」変更はもう言い訳にならない。
      const target = api === "saveDocument" ? (args[0] as { path: string }).path : args[0];
      if (target === PATH && !after.some((h) => h.action === "failAfter")) {
        if (api === "readDocument" || api === "saveDocument" || api === "documentRevision") silent = false;
        if (api === "readDocument" && service.session?.path !== PATH) openedDisk = (result as { content: string }).content;
      }
      if (api === "saveDocument" && args[0] != null && (args[0] as { path: string }).path === PATH) {
        const content = (args[0] as { content: string }).content;
        // 原本に残った。このあとすぐ外で上書きされて落ちても、守る対象から外さない。
        stored.add(content);
        // 部分決定の結果が原本に書けて、成功を返したら、それが利用者の本文になる。書けなかった・成功を返さなかった
        // 選択は選び直せばよい（材料の自分の本文は画面と控えに、外部の版 B は履歴に残っている）。
        if (partial != null && content === partial && !after.some((h) => h.action === "failAfter")) mustKeep = partial;
        if (content === decidedBody && !after.some((h) => h.action === "failAfter")) {
          unseen = decidedBody;
          unseenKept = false;
        }
        // 書けて、応答までにディスクを変える通知が割り込まず、成功を返したなら、確かめて保存できた。
        // 通知の無い上書きはサービスが知りようがないので、書けた時点で保存できたとみなす。
        const disturbed = after.some((h) => h.action !== "silent" && h.action !== "other" && !(USERS as readonly string[]).includes(h.action));
        if (!disturbed) verified.add(content);
      }
      for (const h of after) {
        if (h.action === "failAfter") {
          trace.push(`  hook ${api}#${n} failAfter（実際には済んだ）`);
          reached.add(`hook ${api} after failAfter`);
          fired.failures.add(`${api} after`);
          if (api === "setAsideBody") keepFailed = true;
          throw new native.NativeError("IO_ERROR");
        }
        await runHook(h, api, n);
      }
      return result;
    }) as never);
  }

  /** 開く。開けなければ何も公開しない（古い本文だけが画面に残らない）。 */
  const open = async (): Promise<boolean> => {
    wanted = PATH;
    const opened = await service.open(PATH).catch(() => false);
    if (opened) warned = false;
    if (!opened && service.session?.path === PATH && !hooks.some((h) => h.action === "openOther")) broken ??= "I2 開けなかったのに本文を公開した";
    return opened;
  };

  /** 比べる画面を開く。見せた本文は、その瞬間に停止しても復元できる（I8。まだ一度も控えに無かった追記を含む）。 */
  const openCompare = async (): Promise<ConflictCompare | null> => {
    snapshotFailed = false;
    const opened = await service.openConflictCompare().catch(() => null);
    if (opened) {
      if (opened.mine !== service.session?.text) broken ??= "I8 比べる画面の本文が今の原稿と違う";
      const live = recoveryState().live.find((s) => s.path === PATH)?.content;
      if (!snapshotFailed && live !== opened.mine) broken ??= "I8 比べる画面に出した本文が控えに無い";
    }
    return opened;
  };

  const check = async (afterTick: boolean): Promise<string | null> => {
    if (broken) return broken;
    // 届いた通知の読み直しが途中なら、進められるだけ進めてから確かめる。
    await flush();
    // 読むあいだに保存が進むことがあるので、ディスクと session が同じ瞬間の組になるまで読み直す。
    let disk: string | null;
    let otherDisk: string | null;
    let before: DocumentSession | null;
    do {
      before = service.session;
      disk = await diskOf(PATH);
      otherDisk = await diskOf(OTHER);
      await flush();
    } while (service.session !== before || (await diskOf(PATH)) !== disk || service.session !== before);
    if (broken) return broken;
    // ここから先は同期。同じ瞬間の session・Editor・控えを比べる。
    const { session } = service.store.get();
    if (session?.path === OTHER) {
      // 別の文書へ移った。離れた文書の本文は、ディスクか控えに残っている。移った先は未編集なのでディスクと同じ。
      if (session.saveState === "clean" && !silent && !warned && session.text !== otherDisk) return "I2 確かめていないのに保存済み（別の文書）";
    }
    const recovery = recoveryState();
    const live = recovery.live.filter((s) => s.path === PATH).map((s) => s.content);
    const discarded = recovery.discarded.map((s) => s.content);
    if (session?.path === PATH && session.saveState === "clean" && disk === session.text) verified.add(session.text);
    for (const text of [disk, ...live, ...discarded]) if (text != null) stored.add(text);
    trace.push(
      `  -> state=${session?.saveState ?? "closed"} text=${JSON.stringify(session?.text)} editor=${JSON.stringify(editor)} disk=${JSON.stringify(disk)} live=${JSON.stringify(live)} mustKeep=${JSON.stringify(mustKeep)}`,
    );
    if (
      mustKeep != null &&
      !(session?.path === PATH && session.text === mustKeep) &&
      disk !== mustKeep &&
      !live.includes(mustKeep) &&
      !discarded.includes(mustKeep) &&
      !verified.has(mustKeep)
    ) {
      return "I1 本文を失った";
    }
    if (unseen != null) {
      const found = live.includes(unseen) || discarded.includes(unseen);
      unseenKept ||= discarded.includes(unseen);
      if (unseenKept && !found) return "I7 書けたが画面に出ていない本文を、残したあとで失った";
      if (!found && !keepFailed) return "I7 書けたが画面に出ていない本文が、画面にも控えにも無い";
      // 残せなかった。次の周期でやり直せるよう、文書は競合か削除のまま開いている。
      if (!found && (session?.path !== PATH || (session.saveState !== "conflict" && session.saveState !== "missing"))) {
        return "I7 書けたが画面に出ていない本文を残せないまま、競合を終えた";
      }
    }
    if (session?.path === PATH && session.saveState === "clean" && !silent && !warned && disk !== session.text) return "I2 確かめていないのに保存済み";
    if (session && editor !== session.text) return "I3 Editor と画面の本文が食い違う";
    if (
      afterTick &&
      !snapshotFailed &&
      session?.path === PATH &&
      session.saveState !== "clean" &&
      session.saveState !== "recovered" &&
      // 控えが要るのは、利用者が書いてまだ確かめて保存できていない本文。外から読んだ本文や、確かめて保存できた本文
      // （外で消されただけ・未編集）は控えが無くてよい。
      session.text === mustKeep &&
      !verified.has(session.text) &&
      live[0] !== session.text
    ) {
      return "I3 控えと画面の本文が食い違う";
    }
    return null;
  };

  /** 外部の版を選んで解決する前に、自分の本文が退避されていること（I1）。 */
  const settledToTheirs = (before: string | null) => {
    if (service.session?.path !== PATH || service.session.saveState !== "clean") return null;
    const { discarded } = recoveryState();
    if (before != null && mustKeep === before && !discarded.some((s) => s.content === before) && !verified.has(before)) {
      return "I1 退避せずに外部の版にした";
    }
    mustKeep = null;
    return null;
  };

  // 最初の open もフックの下で行う。
  trace.push("op open（最初）");
  await open();
  let result = await check(false);
  if (result) return `${result}\n${trace.join("\n")}`;

  for (const op of ops) {
    trace.push(`op ${op}`);
    const session = service.session;
    let afterTick = false;
    if (op.startsWith("notice:")) await notice(op.slice("notice:".length) as Notice);
    else
      switch (op) {
        case "edit":
          type();
          break;
        case "ask":
        case "confirm":
        case "openOther":
          user(op);
          await flush();
          break;
        case "save":
          await service.save();
          break;
        case "tick":
          snapshotFailed = false;
          keepFailed = false;
          fresh = false;
          await vi.advanceTimersByTimeAsync(5000);
          afterTick = !snapshotFailed && !fresh;
          break;
        case "compare":
          if (session?.saveState !== "conflict") break;
          compare = await openCompare();
          break;
        case "decideMine":
        case "decideTheirs":
        case "decidePartial": {
          if (service.session?.saveState !== "conflict") break;
          compare ??= await openCompare();
          if (!compare) break;
          const mineBefore = service.session.text;
          snapshotFailed = false;
          fresh = false;
          partial = op === "decidePartial" ? `${compare.mine}\n部分${++unique}` : null;
          decidedBody = partial;
          const decision = op === "decideMine" ? "mine" : op === "decideTheirs" ? "theirs" : { content: partial! };
          deciding = compare.revision;
          if (op === "decideTheirs") offered.add(mineBefore);
          let decided;
          try {
            // App と同じ: 決着した瞬間に Editor に入れる。
            decided = await service.decideConflict(compare.revision, decision, (content) => {
              editor = content;
              // 画面に出た。ここからは「書けたのに出していない本文」ではない。
              partial = null;
              unseen = null;
            });
          } catch (error) {
            trace.push(`  threw ${String(error)}`);
            return `I4 decideConflict が例外を外へ出した\n${trace.join("\n")}`;
          } finally {
            deciding = null;
            compare = null;
            partial = null;
            decidedBody = null;
          }
          trace.push(`  decided ${JSON.stringify(decided)}`);
          reached.add(`decide ${op} ${decided.outcome}`);
          // 退避で live の控えは空になる。決めずに戻ったら、定期の控えを待たずに書き直してある。
          const undecided = service.session;
          if (
            !snapshotFailed &&
            !fresh &&
            (undecided?.saveState === "conflict" || undecided?.saveState === "missing") &&
            undecided.text === mustKeep &&
            !verified.has(undecided.text) &&
            recoveryState().live.find((s) => s.path === PATH)?.content !== undecided.text
          ) {
            return `I3 決めた直後に控えと画面の本文が食い違う\n${trace.join("\n")}`;
          }
          if (op === "decideTheirs" && decided.outcome === "resolved") {
            const wrong = settledToTheirs(mineBefore);
            if (wrong) return `${wrong}\n${trace.join("\n")}`;
          }
          break;
        }
        case "keepMine":
          await service.keepMine().catch(() => {});
          break;
        case "reload": {
          if (session?.saveState !== "conflict") break;
          const mineBefore = session.text;
          offered.add(mineBefore);
          await service.reloadFromDisk().catch(() => {});
          const wrong = settledToTheirs(mineBefore);
          if (wrong) return `${wrong}\n${trace.join("\n")}`;
          break;
        }
        case "closeStart":
          pending.push(service.close().catch(() => false));
          break;
        case "closeWait":
          await Promise.all(pending.splice(0));
          break;
        case "close":
          await service.close().catch(() => false);
          break;
        case "discardClose": {
          // 確認画面で「破棄して閉じる」。捨てた本文は退避してから閉じる。
          if (!session?.problem || session.saveState === "recovered") break;
          if (session.path === PATH) await giveUp(session.text, () => service.close(session));
          break;
        }
        case "restart": {
          // 落ちて起動し直す（閉じる確認も保存も無い）。控えとディスクだけが残る。古い本文の時計は止める。
          await Promise.all(pending.splice(0));
          (service as unknown as { clearTimers: () => void }).clearTimers();
          service = create();
          asked = null;
          watch();
          editor = null;
          if (mustKeep != null && !stored.has(mustKeep)) mustKeep = null;
          // 残せないまま落ちた。メモリにしか無かった。
          if (!unseenKept) unseen = null;
          await open();
          break;
        }
        case "acceptRecovered":
          service.acceptRecovered();
          break;
        case "discardRecovered": {
          if (session?.saveState !== "recovered") break;
          const mineBefore = session.text;
          offered.add(mineBefore);
          await service.discardRecovered().catch(() => null);
          const wrong = settledToTheirs(mineBefore);
          if (wrong) return `${wrong}\n${trace.join("\n")}`;
          break;
        }
        case "open": {
          if (session?.path === PATH) break;
          // サービスがディスクを読む。読めたなら、それまでの通知の無い変更はもう知っている。
          await open();
          break;
        }
      }
    reached.add(`op ${op} ${service.session?.saveState ?? "closed"}`);
    result = await check(afterTick);
    if (result) return `${result}\n${trace.join("\n")}`;
  }
  // 最後に、始めた閉じる操作を待ち、時間を進めて落ち着いたところでも確かめる。
  trace.push("op 終わり（closeWait + tick）");
  await Promise.all(pending.splice(0));
  snapshotFailed = false;
  fresh = false;
  await vi.advanceTimersByTimeAsync(5000);
  result = await check(!snapshotFailed && !fresh);
  return result ? `${result}\n${trace.join("\n")}` : null;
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

  const FAILURES = APIS.flatMap((api) => [`${api} before`, `${api} after`]);
  const INTERRUPTIONS = [...NOTICES, "close", "edit"] as const;

  it(`固定シードの ${SEEDS} 通りの順序で、本文を失わず、確かめずに保存済みとせず、Editor・本文・控えが食い違わず、B 以外に書かない`, async () => {
    const failures: string[] = [];
    for (let seed = 1; seed <= SEEDS && failures.length < 3; seed += 1) {
      const { broken } = await run(`seed=${seed}`, scenario(seed));
      if (broken) failures.push(broken);
    }
    expect(failures.join("\n\n")).toBe("");
  });

  it("主な流れの全ネイティブ呼び出しで、外部の通知の全種類と、呼び出しの失敗の全種類を総当たりしても、不変条件が成り立つ", async () => {
    const before = new Set(reached);
    reached.clear();
    const failures: string[] = [];
    let runs = 0;
    const attempt = async (name: string, s: Scenario) => {
      runs += 1;
      const result = await run(name, s);
      if (result.broken) failures.push(result.broken);
      return result.calls;
    };
    for (const [name, ops] of Object.entries(FLOWS)) {
      const total = await attempt(name, { ops, hooks: [] });
      const fails: Hook[] = [];
      const notices: Hook[] = [];
      for (let nth = 0; nth < total; nth += 1) {
        fails.push({ nth, phase: "before", action: "failBefore" }, { nth, phase: "after", action: "failAfter" });
        for (const action of INTERRUPTIONS) notices.push({ nth, phase: "before", action }, { nth, phase: "after", action });
      }
      for (const hook of [...fails, ...notices]) await attempt(name, { ops, hooks: [hook] });
      for (const notice of notices) for (const fail of fails) await attempt(name, { ops, hooks: [notice, fail] });
    }
    if (process.env.MODEL_COVERAGE) {
      const { writeFileSync } = await import("node:fs");
      writeFileSync(process.env.MODEL_COVERAGE, [`runs ${runs} broken ${failures.length}`, ...[...reached].sort(), "---random", ...[...before].sort(), "---", ...failures].join("\n"));
    }
    expect(failures.slice(0, 3).join("\n\n")).toBe("");
    // 網羅の表明: 起きなかった組み合わせがあれば、通ったことにしない（呼び出しや通知の種類を足したら流れも足す）。
    const expected = [
      ...APIS.flatMap((api) => INTERRUPTIONS.flatMap((n) => [`hook ${api} before ${n}`, `hook ${api} after ${n}`])),
      ...INTERRUPTIONS.flatMap((n) => FAILURES.map((f) => `pair ${n} x ${f}`)),
    ];
    expect(expected.filter((x) => !reached.has(x))).toEqual([]);
  }, 120_000);

  it("書き込み・照合・読み込みの応答を待つあいだに、外部の通知と利用者の操作を 3 つまで続けても、不変条件が成り立つ", async () => {
    reached.clear();
    const failures: string[] = [];
    const during = ["change", "same", "restore", "remove", "other", ...USERS] as const;
    const targets: readonly [string, readonly Api[]][] = [
      ["保存", ["saveDocument", "documentRevision", "readDocument", "discardRecoverySnapshot", "setAsideBody"]],
      ["自分の変更を残す", ["saveDocument", "documentRevision", "readDocument", "discardRecoverySnapshot", "setAsideBody"]],
      ["比べてすべて外部", ["saveDocument", "documentRevision", "readDocument", "discardRecoverySnapshot", "setAsideBody"]],
      ["比べて部分", ["saveDocument", "documentRevision", "readDocument", "discardRecoverySnapshot", "setAsideBody"]],
      ["古い控えを残す", ["backupExternalRevision"]],
      ["古い控えから部分", ["saveDocument", "documentRevision", "readDocument", "discardRecoverySnapshot", "setAsideBody"]],
      ["開き直す", ["saveDocument", "documentRevision", "readDocument", "discardRecoverySnapshot", "setAsideBody"]],
    ];
    for (const [name, apis] of targets) {
      const ops = FLOWS[name]!;
      for (const api of apis) {
        for (let nth = 0; nth < 4; nth += 1) {
          const at = (action: HookAction): Hook => ({ api, nth, phase: "after", action });
          const called = reachedCalls(await run(name, { ops, hooks: [at("other")] }), api);
          if (called <= nth) break;
          for (const a of during) for (const b of during) for (const c of during) {
            const { broken } = await run(name, { ops, hooks: [at(a), at(b), at(c)] });
            if (broken) failures.push(broken);
          }
        }
      }
    }
    if (process.env.MODEL_COVERAGE) {
      const { writeFileSync } = await import("node:fs");
      writeFileSync(`${process.env.MODEL_COVERAGE}.3`, [`broken ${failures.length}`, "---", ...failures].join("\n"));
    }
    expect(failures.slice(0, 3).join("\n\n")).toBe("");
    const expected = ["saveDocument", "documentRevision", "readDocument", "backupExternalRevision", "discardRecoverySnapshot", "setAsideBody"].flatMap((api) =>
      during.map((action) => `hook ${api} after ${action}`),
    );
    expect(expected.filter((x) => !reached.has(x))).toEqual([]);
  }, 120_000);

  /**
   * モデルが見逃さない（PR #117 の独立レビュー）。書込中の通知を「開いたときの版と同じ本文だから」と捨てる誤りを
   * わざと入れる。`silent`（通知の無い変更）のあとに読み直しが済んでいる・そのあと落ちる、の例外を重ねても検出する。
   */
  class DropsRestored extends DocumentService {
    private openedAs: string | null = null;
    override async open(path: string): Promise<boolean> {
      const opened = await super.open(path);
      if (opened && path === PATH) this.openedAs = (await real.documentRevision(path).catch(() => null))?.contentHash ?? null;
      return opened;
    }
    override async handleExternalChange(path: string, revision: DiskRevision): Promise<void> {
      const { phase } = (this as unknown as { flow: { phase: string } }).flow;
      if (phase === "writing" && path === PATH && revision.contentHash === this.openedAs) return;
      return super.handleExternalChange(path, revision);
    }
  }
  it("部分決定を書く直前に、追記・外部の通知を 3 つまで続け、あとで外から上書きし、控えの失敗を重ねても、書けた本文を捨てない", async () => {
    reached.clear();
    const failures: string[] = [];
    const ops: Op[] = ["edit", "notice:change", "tick", "compare", "decidePartial", "notice:change", "tick", "keepMine", "notice:change", "tick"];
    const clean = await run("部分決定", { ops: ops.slice(0, 5), hooks: [] });
    const keeps = (["writeRecoverySnapshot", "setAsideBody"] as const).flatMap((api) =>
      [0, 1, 2].flatMap((more) => {
        const nth = reachedCalls(clean, api) + more - 1;
        return [{ api, nth, phase: "before", action: "failBefore" }, { api, nth, phase: "after", action: "failAfter" }] satisfies Hook[];
      }),
    );
    const before = ["edit", "change", "writeBack", "same", "remove", "confirm"] as const;
    const at = (action: HookAction): Hook => ({ api: "saveDocument", nth: 0, phase: "before", action });
    for (const a of before) for (const b of before) for (const c of before) for (const fail of [null, ...keeps]) {
      const { broken } = await run("部分決定", { ops, hooks: [at(a), at(b), at(c), ...(fail ? [fail] : [])] });
      if (broken) failures.push(broken);
    }
    expect(failures.slice(0, 3).join("\n\n")).toBe("");
    expect(before.filter((x) => x !== "confirm" && !reached.has(`hook saveDocument before ${x}`))).toEqual([]);
  }, 60_000);

  /** 外で変わって元に戻ったとき、書けた本文を控えに残し忘れる誤り（42db480 まで）。 */
  class ForgetsUnseen extends DocumentService {
    constructor() {
      super();
      Object.defineProperty(this, "unseen", { get: () => null, set: () => {} });
    }
  }
  it("モデルが見逃さない: 書けたが画面に出ていない本文を残し忘れる誤りを、原本にまだあるうちに検出する", async () => {
    const hooks = (["edit", "change", "writeBack"] as const).map((action): Hook => ({ api: "saveDocument", nth: 0, phase: "before", action }));
    const scenario: Scenario = { ops: ["edit", "notice:change", "compare", "decidePartial"], hooks };
    expect((await run("残し忘れる", scenario, () => new ForgetsUnseen())).broken).toMatch(/^I7/);
    expect((await run("残す", scenario)).broken).toBe(null);
  });

  /** M の退避を live の控えで中継する誤り（15e27fb まで）。 */
  class RelaysThroughLive extends DocumentService {
    constructor() {
      super();
      const keepUnseen = async () => {
        const self = this as unknown as { unseen: { path: string; content: string; base: DiskRevision | null } | null; flow: { phase: string }; writeLatest(path: string): Promise<void> };
        const { unseen } = self;
        if (!unseen || self.flow.phase === "verifying") return true;
        await native.writeRecoverySnapshot(unseen.path, unseen.content, unseen.base);
        await native.discardRecoverySnapshot(unseen.path);
        self.unseen = null;
        await self.writeLatest(unseen.path);
        return true;
      };
      Object.defineProperty(this, "keepUnseen", { value: keepUnseen });
    }
  }
  it("モデルが見逃さない: 退避が live の控えを中継する誤りを、停止しうる位置で検出する", async () => {
    const scenario: Scenario = {
      ops: ["edit", "notice:change", "compare", "decidePartial"],
      hooks: [{ api: "saveDocument", nth: 0, phase: "after", action: "edit" }],
    };
    expect((await run("中継する", scenario, () => new RelaysThroughLive())).broken).toMatch(/^I8/);
    expect((await run("直接退避する", scenario)).broken).toBe(null);
  });

  /** Editor への反映を、控えの片付けが済むまで遅らせる誤り（f198554 まで）。 */
  class ShowsLate extends DocumentService {
    override async decideConflict(...[b, decision, show]: Parameters<DocumentService["decideConflict"]>) {
      const decided = await super.decideConflict(b, decision);
      if (decided.apply != null) show?.(decided.apply);
      return decided;
    }
  }
  it("モデルが見逃さない: 比べる画面を開くあいだの追記を控えに書かずに見せる誤りを検出する", async () => {
    // 外部の版を読んだあとに同期した本文を、書き直さずにそのまま渡す（PR #117 の c6f2357 への独立レビュー）。
    class OpensUnkept extends DocumentService {
      override async openConflictCompare(): Promise<ConflictCompare | null> {
        const inner = this as unknown as { writeLatest: (path: string) => Promise<string | undefined> };
        const write = inner.writeLatest.bind(this);
        let wrote = false;
        inner.writeLatest = async (path) => {
          if (!wrote) await write(path);
          wrote = true;
          return this.session?.text;
        };
        try {
          return await super.openConflictCompare();
        } finally {
          inner.writeLatest = write;
        }
      }
    }
    const ops: Op[] = ["edit", "notice:change", "compare"];
    const reads = reachedCalls(await run("前", { ops: ops.slice(0, 2), hooks: [] }), "readDocument");
    const typed: Scenario = { ops, hooks: [{ api: "readDocument", nth: reads, phase: "after", action: "edit" }] };
    expect((await run("控えに書かずに見せる", typed, () => new OpensUnkept())).broken).toMatch(/^I8 /);
    expect((await run("正しい実装", typed)).broken).toBeNull();
  });

  // Editor は開き始めてから読み取り専用だが、Editor を通らない編集（Front Matter）は届く。サービスだけでも守る。
  const opening: Op[] = ["edit", "notice:change", "compare"];
  const whileReading = async (actions: readonly HookAction[]): Promise<Scenario> => {
    const nth = reachedCalls(await run("前", { ops: opening.slice(0, 2), hooks: [] }), "readDocument");
    return { ops: opening, hooks: actions.map((action) => ({ api: "readDocument", nth, phase: "after", action })) };
  };

  it("比べる画面の読み込みを待つあいだに、追記・削除・取り消し・定期の控え・外部の変更を 4 つまで続けても、見せた本文が控えにある", async () => {
    reached.clear();
    const failures: string[] = [];
    const during = [...REVERTS, "edit", "change"] as const;
    for (const a of during) for (const b of during) for (const c of during) for (const d of during) {
      const { broken } = await run("開く途中", await whileReading([a, b, c, d]));
      if (broken) failures.push(broken);
    }
    expect(failures.slice(0, 3).join("\n\n")).toBe("");
    expect(during.filter((x) => !reached.has(`hook readDocument after ${x}`))).toEqual([]);
  }, 60_000);

  it("モデルが見逃さない: 読み込みの前に書いた本文と同じなら控えもあるとみなす誤りを、削除して戻す順序で検出する", async () => {
    // 182ac13 まで。書いた本文が今の原稿と同じなら、途中で控えが替わっていても書き直さない。
    class TrustsEarlierKeep extends DocumentService {
      override async openConflictCompare(): Promise<ConflictCompare | null> {
        const inner = this as unknown as { writeLatest: (path: string) => Promise<string | undefined> };
        const write = inner.writeLatest.bind(this);
        let first: string | undefined;
        inner.writeLatest = async (path) => {
          // 定期の控えも同じ入口を通る。比べる画面を開く流れの書き直しだけを省くよう、読み込みが返ったあとに限る。
          if (first != null && returned && this.session?.text === first) return first;
          const kept = await write(path);
          first ??= kept;
          return kept;
        };
        let returned = false;
        const read = vi.mocked(native.readDocument).getMockImplementation()!;
        vi.mocked(native.readDocument).mockImplementation(async (path) => {
          const doc = await read(path);
          returned = true;
          return doc;
        });
        try {
          return await super.openConflictCompare();
        } finally {
          inner.writeLatest = write;
          vi.mocked(native.readDocument).mockImplementation(read);
        }
      }
    }
    const back = await whileReading(["erase", "period", "undo"]);
    expect((await run("前の控えを信じる", back, () => new TrustsEarlierKeep())).broken).toMatch(/^I8 /);
    expect((await run("正しい実装", back)).broken).toBeNull();
  });

  it("モデルが見逃さない: Editor への反映が控えの片付けまで遅れる誤りを、待ちのあいだの入力で検出する", async () => {
    const ops = FLOWS["比べて部分"]!;
    const before = reachedCalls(await run("前", { ops: ops.slice(0, ops.indexOf("decidePartial")), hooks: [] }), "clearRecoverySnapshot");
    const late = { ops, hooks: [{ api: "clearRecoverySnapshot", nth: before, phase: "after", action: "edit" }] satisfies Hook[] };
    expect((await run("遅れる", late, () => new ShowsLate())).broken).toMatch(/^I3 決着した本文と食い違う/);
    expect((await run("遅れない", late)).broken).toBe(null);
  });

  it.each<[string, Op[], string]>([
    ["そのまま", ["notice:change", "compare", "decidePartial"], "I2"],
    ["古い silent が残りうる", ["notice:silent", "notice:change", "compare", "decidePartial"], "I2"],
    ["決めてすぐ落ちる", ["notice:change", "compare", "decidePartial", "restart"], "I2"],
    ["古い silent のあとに決めてすぐ落ちる", ["notice:silent", "notice:change", "compare", "decidePartial", "restart"], "I2"],
    ["書けた直後にも silent が重なり、すぐ落ちる", ["notice:silent", "notice:change", "compare", "decidePartial", "restart"], "I1"],
  ])("モデルが見逃さない: 書き戻しの通知を捨てる誤りを検出する（%s）", async (name, ops, invariant) => {
    const nth = reachedCalls(await run(name, { ops: STALE_CONFLICT, hooks: [] }), "saveDocument");
    const hooks: Hook[] = [{ api: "saveDocument", nth, phase: "after", action: "restore" }];
    if (invariant === "I1") hooks.push({ api: "saveDocument", nth, phase: "after", action: "silent" });
    const scenario = { ops: [...STALE_CONFLICT, ...ops], hooks };
    expect((await run(name, scenario, () => new DropsRestored())).broken?.slice(0, 2)).toBe(invariant);
    expect((await run(name, scenario)).broken).toBe(null);
  });

  it("モデルが見逃さない（ADR-041）: backupExternalRevision の CONFLICT 後に旧版 B へ保存を続行する誤りを I5 で検出する", async () => {
    // 退避失敗（CONFLICT）を握りつぶして未確認の最新外部版 C を上書きしようとする誤り（#104 再現）。
    class IgnoresBackupConflict extends DocumentService {
      override async decideConflict(
        b: DiskRevision,
        decision: "mine" | "theirs" | { content: string },
        show?: Parameters<DocumentService["decideConflict"]>[2],
      ) {
        const result = await super.decideConflict(b, decision, show);
        if (decision === "mine" && result.outcome === "changed" && this.session?.saveState === "conflict") {
          const s = this.session;
          const now = await native.documentRevision(s.path).catch(() => null);
          if (now && now.contentHash !== b.contentHash) {
            // 退避 CONFLICT 後の最新 C を確認せず上書き保存を強行してしまう誤り
            await native.saveDocument({
              path: s.path,
              content: s.text,
              lineEnding: s.lineEnding,
              hasBom: s.hasBom,
              expectedRevision: now,
              keepExternal: true,
            });
          }
        }
        return result;
      }
    }
    const ops: Op[] = [...STALE_CONFLICT, "compare", "decideMine"];
    const scenario: Scenario = {
      ops,
      hooks: [{ api: "backupExternalRevision", nth: 0, phase: "before", action: "silent" }],
    };
    expect((await run("退避CONFLICT無視", scenario, () => new IgnoresBackupConflict())).broken).toMatch(/^I5 /);
    expect((await run("ADR-041実装", scenario)).broken).toBeNull();
  });
});
