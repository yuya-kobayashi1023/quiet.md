/**
 * 実アプリ E2E（`e2e-native/`）の WebView2 起動・CDP 接続・終了・失敗時クリーンアップの共通ヘルパ。
 *
 * `global-setup.ts`（初回ウォームアップ）と `fixtures.ts`（各テストの起動・終了）の両方から使う。
 * テストは利用者の画面のフォーカスを奪わない（AUTO-110、G-027）。
 */
import { spawnSync, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium, type Browser, type Page } from "@playwright/test";

export const IDENTIFIER = "com.quiet-md.e2e";
export const EXE = path.resolve("src-tauri/target/debug/quiet-md.exe");
/**
 * WebView2 の DevTools Protocol の口。`tauri.e2e.conf.json` の `additionalBrowserArgs` と揃える。
 * テストは直列（workers: 1）なので固定でよい。
 */
export const CDP_PORT = 9223;
/** アプリの本体ページの URL（`tauri build` の frontendDist は Windows では http://tauri.localhost から配る）。 */
export const APP_URL = /^https?:\/\/tauri\.localhost\//;

export const DEFAULT_POLL_INTERVALS = [50, 100, 150, 250] as const;
export const WARMUP_CONNECT_TIMEOUT_MS = 90_000;
export const NORMAL_CONNECT_TIMEOUT_MS = 30_000;
export const GRACEFUL_CLOSE_TIMEOUT_MS = 5_000;
export const PORT_CLOSE_TIMEOUT_MS = 30_000;

/** CDP の `/json/list` が返す 1 件。 */
export interface CdpTarget {
  type: string;
  url: string;
}

export interface RunningProcess {
  browser?: Browser;
  child: ChildProcess;
  exited: () => string | null;
}

export interface PollOptions {
  timeoutMs: number;
  intervals?: readonly number[];
}

export interface ConnectOptions {
  timeoutMs?: number;
  intervals?: readonly number[];
  pid?: number;
  exePath?: string;
  ebWebViewPath?: string | null;
}

export interface ProcessEntry {
  ProcessId: number;
  ParentProcessId: number;
  Name: string;
  ExecutablePath: string | null;
  CommandLine: string | null;
}

export interface ProcessSnapshot {
  totalQuiet: number;
  totalWebView: number;
  e2eQuietPids: number[];
  e2eWebViewPids: number[];
  queryError: string | null;
}

/** `%LOCALAPPDATA%\com.quiet-md.e2e\EBWebView`（WebView2 の User Data Folder）。 */
export function ebWebViewDir(localAppData: string | undefined = process.env.LOCALAPPDATA): string | null {
  return localAppData ? path.join(localAppData, IDENTIFIER, "EBWebView") : null;
}

/** `%APPDATA%\com.quiet-md.e2e`（Roaming AppData。設定・recovery snapshot 等）。 */
export function roamingAppDataDir(appData: string | undefined = process.env.APPDATA): string | null {
  return appData ? path.join(appData, IDENTIFIER) : null;
}

export async function pollUntil(
  predicate: () => boolean | Promise<boolean>,
  options: PollOptions,
): Promise<boolean> {
  const intervals = options.intervals ?? DEFAULT_POLL_INTERVALS;
  const deadline = Date.now() + options.timeoutMs;
  let attempt = 0;
  while (true) {
    if (await predicate()) return true;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    const delay = intervals[Math.min(attempt, intervals.length - 1)] ?? 250;
    attempt += 1;
    await new Promise((resolve) => setTimeout(resolve, Math.min(delay, remaining)));
  }
}

export async function cdpTargets(port: number): Promise<CdpTarget[] | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`);
    return res.ok ? ((await res.json()) as CdpTarget[]) : null;
  } catch {
    return null;
  }
}

export async function cdpAlive(port: number): Promise<boolean> {
  try {
    return (await fetch(`http://127.0.0.1:${port}/json/version`)).ok;
  } catch {
    return false;
  }
}

function summarizeTargets(targets: CdpTarget[] | null): string {
  if (targets === null) return "null";
  if (targets.length === 0) return "[]";
  return `[${targets.map((t) => `${t.type}:${t.url}`).join(",")}]`;
}

function normalizePathKey(p: string): string {
  return p.replace(/\\/g, "/").toLowerCase();
}

/** `Win32_Process` 一覧から、E2E 用 `com.quiet-md.e2e`（および指定 `rootPid`）に属するプロセスだけを抽出する。 */
export function selectE2eProcesses(
  entries: readonly ProcessEntry[],
  criteria: { exePath: string; identifier: string; port: number; rootPid?: number },
): { e2eQuietPids: number[]; e2eWebViewPids: number[] } {
  const normalizedExe = normalizePathKey(criteria.exePath);
  const idLower = criteria.identifier.toLowerCase();
  const portFlag = `--remote-debugging-port=${criteria.port}`;

  const matched = new Set<number>();
  if (criteria.rootPid !== undefined) {
    matched.add(criteria.rootPid);
  }
  for (const entry of entries) {
    const name = entry.Name.toLowerCase();
    const exe = entry.ExecutablePath ? normalizePathKey(entry.ExecutablePath) : "";
    const cmd = (entry.CommandLine ?? "").toLowerCase();
    const cmdNorm = normalizePathKey(cmd);
    if (name === "quiet-md.exe") {
      if (exe === normalizedExe || cmdNorm.includes(normalizedExe)) {
        matched.add(entry.ProcessId);
      }
    } else if (name === "msedgewebview2.exe") {
      if (cmd.includes(idLower) || cmd.includes(portFlag)) {
        matched.add(entry.ProcessId);
      }
    }
  }

  let grew = true;
  while (grew) {
    grew = false;
    for (const entry of entries) {
      if (!matched.has(entry.ProcessId) && matched.has(entry.ParentProcessId)) {
        matched.add(entry.ProcessId);
        grew = true;
      }
    }
  }

  const e2eQuietPids: number[] = [];
  const e2eWebViewPids: number[] = [];
  for (const entry of entries) {
    if (!matched.has(entry.ProcessId)) continue;
    const name = entry.Name.toLowerCase();
    if (name === "quiet-md.exe") e2eQuietPids.push(entry.ProcessId);
    else if (name === "msedgewebview2.exe") e2eWebViewPids.push(entry.ProcessId);
  }
  return { e2eQuietPids, e2eWebViewPids };
}

/** タイムアウト診断・残存プロセス確認のため、`quiet-md.exe` / `msedgewebview2.exe` の稼働状況を取得する。 */
export function queryProcessSnapshot(criteria: {
  exePath?: string;
  identifier?: string;
  port?: number;
  rootPid?: number;
} = {}): ProcessSnapshot {
  if (process.platform !== "win32") {
    return { totalQuiet: 0, totalWebView: 0, e2eQuietPids: [], e2eWebViewPids: [], queryError: null };
  }
  const script =
    "$p = @(Get-CimInstance Win32_Process -Filter \"Name='quiet-md.exe' OR Name='msedgewebview2.exe'\" " +
    "| Select-Object ProcessId, ParentProcessId, Name, ExecutablePath, CommandLine); " +
    "if ($p.Count -eq 0) { '[]' } else { ConvertTo-Json -InputObject $p -Compress }";
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    timeout: 10_000,
  });
  if (result.error || result.status !== 0) {
    const reason = result.error ? String(result.error) : `exit=${result.status} ${result.stderr.trim()}`;
    return { totalQuiet: 0, totalWebView: 0, e2eQuietPids: [], e2eWebViewPids: [], queryError: reason };
  }
  const raw = result.stdout.trim();
  if (!raw) {
    return { totalQuiet: 0, totalWebView: 0, e2eQuietPids: [], e2eWebViewPids: [], queryError: null };
  }
  try {
    const parsed = JSON.parse(raw) as ProcessEntry | ProcessEntry[];
    const entries = Array.isArray(parsed) ? parsed : [parsed];
    const totalQuiet = entries.filter((e) => e.Name.toLowerCase() === "quiet-md.exe").length;
    const totalWebView = entries.filter((e) => e.Name.toLowerCase() === "msedgewebview2.exe").length;
    const { e2eQuietPids, e2eWebViewPids } = selectE2eProcesses(entries, {
      exePath: criteria.exePath ?? EXE,
      identifier: criteria.identifier ?? IDENTIFIER,
      port: criteria.port ?? CDP_PORT,
      rootPid: criteria.rootPid,
    });
    return { totalQuiet, totalWebView, e2eQuietPids, e2eWebViewPids, queryError: null };
  } catch (error) {
    return { totalQuiet: 0, totalWebView: 0, e2eQuietPids: [], e2eWebViewPids: [], queryError: String(error) };
  }
}

async function formatStartupDiagnostics(params: {
  port: number;
  elapsedMs: number;
  lastTargets: CdpTarget[] | null;
  transitions: readonly string[];
  exitValue: string | null;
  ebWebViewPath: string | null;
  exePath: string;
  pid?: number;
}): Promise<string> {
  const versionOk = await cdpAlive(params.port);
  const ebExists = params.ebWebViewPath ? existsSync(params.ebWebViewPath) : false;
  const procs = queryProcessSnapshot({
    exePath: params.exePath,
    identifier: IDENTIFIER,
    port: params.port,
    rootPid: params.pid,
  });
  const procSummary = procs.queryError
    ? `query-error(${procs.queryError})`
    : `quiet-md.exe=${procs.totalQuiet}(e2e=[${procs.e2eQuietPids.join(",")}]), ` +
      `msedgewebview2.exe=${procs.totalWebView}(e2e=[${procs.e2eWebViewPids.join(",")}])`;
  const transitionSummary =
    params.transitions.length > 0
      ? `${params.transitions.join(" -> ")} (elapsed=${params.elapsedMs}ms)`
      : `none (elapsed=${params.elapsedMs}ms)`;
  return [
    `- /json/version: ${versionOk ? "ok" : "unreachable"}`,
    `- /json/list: ${JSON.stringify(params.lastTargets)}`,
    `- /json/list transitions: ${transitionSummary}`,
    `- exited() before taskkill: ${params.exitValue ?? "null"}`,
    `- EBWebView (${params.ebWebViewPath ?? "unset"}): ${ebExists ? "exists" : "missing"}`,
    `- processes before taskkill: ${procSummary}`,
  ].join("\n");
}

/**
 * アプリの本体ページが CDP の target に現れてから接続する。
 *
 * `/json/version` は WebView2 の environment ができた時点で応答するが、wry はその後に
 * controller を作って最初の画面へ遷移する。その前に connectOverCDP すると、Playwright が
 * 後から現れるページを取りこぼすことがある（run 49693843897 の「Window が見つからない」）。
 * 待つのは時間ではなく「type が page で URL がアプリのもの」という状態（G-028）。
 */
export async function connect(
  port: number,
  exited: () => string | null,
  options: ConnectOptions = {},
): Promise<Browser> {
  const endpoint = `http://127.0.0.1:${port}`;
  const timeoutMs = options.timeoutMs ?? NORMAL_CONNECT_TIMEOUT_MS;
  const intervals = options.intervals ?? DEFAULT_POLL_INTERVALS;
  const ebPath = options.ebWebViewPath !== undefined ? options.ebWebViewPath : ebWebViewDir();
  const exePath = options.exePath ?? EXE;

  const startedAt = Date.now();
  const transitions: string[] = [];
  let lastTargets: CdpTarget[] | null = null;
  let lastStateKey: string | null = null;
  const state: { earlyExit: string | null } = { earlyExit: null };

  const ready = await pollUntil(
    async () => {
      const elapsedMs = Date.now() - startedAt;
      const exit = exited();
      if (exit) {
        state.earlyExit = exit;
        return true;
      }
      lastTargets = await cdpTargets(port);
      const stateKey = summarizeTargets(lastTargets);
      if (stateKey !== lastStateKey) {
        transitions.push(`${elapsedMs}ms:${stateKey}`);
        lastStateKey = stateKey;
      }
      return lastTargets?.some((t) => t.type === "page" && APP_URL.test(t.url)) ?? false;
    },
    { timeoutMs, intervals },
  );

  if (state.earlyExit !== null) {
    const diagnostics = await formatStartupDiagnostics({
      port,
      elapsedMs: Date.now() - startedAt,
      lastTargets,
      transitions,
      exitValue: state.earlyExit,
      ebWebViewPath: ebPath,
      exePath,
      pid: options.pid,
    });
    throw new Error(`Quiet が終了した（${state.earlyExit}）\n${diagnostics}`);
  }

  if (!ready) {
    const exitAtTimeout = exited();
    const diagnostics = await formatStartupDiagnostics({
      port,
      elapsedMs: Date.now() - startedAt,
      lastTargets,
      transitions,
      exitValue: exitAtTimeout,
      ebWebViewPath: ebPath,
      exePath,
      pid: options.pid,
    });
    throw new Error(`WebView2 にアプリのページが現れない（${timeoutMs}ms 超過）\n${diagnostics}`);
  }

  return chromium.connectOverCDP(endpoint);
}

/**
 * 前のテストのアプリが CDP の口を閉じるまで待つ。
 * WebView2 は子プロセス（msedgewebview2.exe）が口を持つので、親を止めてもすぐには閉じない。
 */
export async function waitForPortClosed(
  port: number,
  timeoutMs: number = PORT_CLOSE_TIMEOUT_MS,
): Promise<void> {
  const closed = await pollUntil(async () => !(await cdpAlive(port)), {
    timeoutMs,
    intervals: DEFAULT_POLL_INTERVALS,
  });
  if (!closed) {
    throw new Error(`前のテストの WebView2 が残っている（port ${port} が ${timeoutMs}ms 以内に閉じない）`);
  }
}

/** アプリの本体ページ（index.html）一覧。DevTools などの補助ページは除く。 */
export function appPages(browser: Browser): Page[] {
  return browser
    .contexts()
    .flatMap((context) => context.pages())
    .filter((page) => !page.url().startsWith("devtools://") && page.url() !== "about:blank");
}

/** 最初の本体ページが現れるまで待つ。アプリが落ちたらすぐ止め、見つからなければ CDP の target 一覧を出す。 */
export async function appPage(
  browser: Browser,
  port: number,
  exited: () => string | null,
  timeoutMs: number = NORMAL_CONNECT_TIMEOUT_MS,
): Promise<Page> {
  let found: Page | undefined;
  const state: { earlyExit: string | null } = { earlyExit: null };
  const ready = await pollUntil(
    () => {
      const exit = exited();
      if (exit) {
        state.earlyExit = exit;
        return true;
      }
      found = appPages(browser)[0];
      return found !== undefined;
    },
    { timeoutMs, intervals: DEFAULT_POLL_INTERVALS },
  );
  if (state.earlyExit !== null) {
    const targets = await cdpTargets(port);
    throw new Error(`Quiet が終了した（${state.earlyExit}）\n/json/list: ${JSON.stringify(targets)}`);
  }
  if (!ready || !found) {
    const targets = await cdpTargets(port);
    throw new Error(`Quiet の Window が見つからない（${timeoutMs}ms 超過）\n/json/list: ${JSON.stringify(targets)}`);
  }
  return found;
}

/**
 * 一時フォルダを作り、実パスで返す。CI の tmpdir は 8.3 形式（`C:\Users\RUNNER~1\…`）なので、
 * そのまま設定の Workspace 履歴へ書くと、アプリが正規化した長いパスと一致しない。
 * 実際の履歴はアプリが正規化したパスで積まれるので、テストもそれにそろえる（fs/promises の realpath は realpath.native と同じく長い名前へ展開する）。
 */
export async function tempDir(prefix: string): Promise<string> {
  return realpath(await mkdtemp(path.join(tmpdir(), prefix)));
}

/** WebView2 の子プロセスごと強制終了し、CDP の口が閉じるまで待つ（クラッシュ再現用）。 */
export async function forceKill(
  running: Partial<RunningProcess>,
  options: { port?: number } = {},
): Promise<void> {
  const port = options.port ?? CDP_PORT;
  await running.browser?.close().catch(() => {});
  if (running.child?.pid && running.exited?.() === null) {
    spawnSync("taskkill", ["/pid", String(running.child.pid), "/T", "/F"], { stdio: "ignore" });
  }
  await waitForPortClosed(port);
}

/**
 * 通常終了を試み、時間内に終了しなければ `taskkill /T /F` へフォールバックする。
 * 正常終了で `EBWebView` プロファイルをクリーンにディスクへフラッシュさせるために使う。
 */
export async function gracefulClose(
  running: RunningProcess,
  options: { port?: number; timeoutMs?: number; log?: string[] } = {},
): Promise<boolean> {
  const port = options.port ?? CDP_PORT;
  const timeoutMs = options.timeoutMs ?? GRACEFUL_CLOSE_TIMEOUT_MS;

  if (running.exited() !== null) {
    await running.browser?.close().catch(() => {});
    await waitForPortClosed(port);
    return true;
  }

  if (running.browser) {
    const pages = appPages(running.browser);
    for (const page of pages) {
      if (running.exited() !== null) break;
      const closeBtn = page.locator(".window-btn--close");
      await closeBtn.click({ timeout: 1_500 }).catch(async () => {
        await page.close().catch(() => {});
      });
    }
    const closed = await pollUntil(
      async () => {
        if (running.exited() !== null) return true;
        if (!running.browser) return false;
        for (const page of appPages(running.browser)) {
          const discardBtn = page.locator(".close-dialog .discard");
          if (await discardBtn.isVisible().catch(() => false)) {
            await discardBtn.click({ timeout: 1_000 }).catch(() => {});
          }
        }
        return running.exited() !== null;
      },
      { timeoutMs, intervals: DEFAULT_POLL_INTERVALS },
    );
    if (closed) {
      await running.browser.close().catch(() => {});
      await waitForPortClosed(port);
      return true;
    }
    options.log?.push(`[teardown] graceful close timed out (${timeoutMs}ms); falling back to taskkill\n`);
  }

  await forceKill(running, { port });
  return false;
}

/** `com.quiet-md.e2e` に属する残存 `quiet-md.exe` / `msedgewebview2.exe` を強制終了してゼロになるまで待つ。 */
export async function terminateE2eProcesses(options: {
  exePath?: string;
  identifier?: string;
  port?: number;
  rootPid?: number;
  timeoutMs?: number;
  log?: string[];
} = {}): Promise<void> {
  if (process.platform !== "win32") return;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const snapshot = queryProcessSnapshot({
      exePath: options.exePath ?? EXE,
      identifier: options.identifier ?? IDENTIFIER,
      port: options.port ?? CDP_PORT,
      rootPid: options.rootPid,
    });
    const pids = [...snapshot.e2eQuietPids, ...snapshot.e2eWebViewPids];
    if (pids.length === 0) return;
    options.log?.push(`[cleanup] terminating lingering E2E processes: ${pids.join(",")}\n`);
    for (const pid of pids) {
      spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
    }
    if (Date.now() >= deadline) return;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

/** ロック解放を待ちながらディレクトリを確実に削除する。削除後に残っていればエラーを投げる。 */
export async function removeDirWithRetry(
  targetDir: string,
  options: { maxRetries?: number; retryDelayMs?: number } = {},
): Promise<void> {
  const maxRetries = options.maxRetries ?? 15;
  const retryDelayMs = options.retryDelayMs ?? 250;
  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      await rm(targetDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      if (!existsSync(targetDir)) return;
      lastError = new Error(`削除後もディレクトリが残っている: ${targetDir}`);
    } catch (error) {
      lastError = error;
    }
    if (attempt < maxRetries) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }
  throw new Error(
    `EBWebView のクリーンアップに失敗した（${targetDir}）: ${String(lastError)}`,
    { cause: lastError },
  );
}

/**
 * 起動失敗（タイムアウト・異常終了）後の決定論的クリーンアップ。
 *
 * 初期化途中の `taskkill /F` で壊れた `%LOCALAPPDATA%\com.quiet-md.e2e\EBWebView` と
 * 残存 `msedgewebview2.exe` を次のテストへ引き継いで連鎖失敗するのを防ぐ（G-028）。
 */
export async function cleanupAfterStartupFailure(
  running?: Partial<RunningProcess>,
  options: {
    port?: number;
    exePath?: string;
    ebWebViewPath?: string | null;
    log?: string[];
  } = {},
): Promise<void> {
  const port = options.port ?? CDP_PORT;
  await running?.browser?.close().catch(() => {});
  if (running?.child?.pid && running.exited?.() === null) {
    spawnSync("taskkill", ["/pid", String(running.child.pid), "/T", "/F"], { stdio: "ignore" });
  }
  await terminateE2eProcesses({
    exePath: options.exePath ?? EXE,
    identifier: IDENTIFIER,
    port,
    rootPid: running?.child?.pid,
    log: options.log,
  });
  await waitForPortClosed(port);
  const ebDir = options.ebWebViewPath !== undefined ? options.ebWebViewPath : ebWebViewDir();
  if (ebDir) {
    options.log?.push(`[cleanup] removing EBWebView: ${ebDir}\n`);
    await removeDirWithRetry(ebDir);
  }
}
