/**
 * 実アプリ E2E（`e2e-native/`）の事前ウォームアップ（Playwright globalSetup）。
 *
 * 新品の CI VM では `%LOCALAPPDATA%\com.quiet-md.e2e\EBWebView` の初回生成と WebView2 Runtime の
 * コールドスタートが 30 秒を超えることがある（run 49832310511）。全テストの前に 1 回だけ
 * 非フォーカス・画面外設定（`tauri.e2e.conf.json`、G-027）のバイナリを起動してページ出現を確認し、
 * 正常終了させて `EBWebView` をクリーンにフラッシュしておく。
 *
 * 1 回目が失敗した場合は残存プロセス終了と `EBWebView` 削除を行ってから 1 回だけクリーン再試行し、
 * それでも失敗した場合は診断情報つきで即座に失敗させる（G-028）。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import {
  CDP_PORT,
  DEFAULT_POLL_INTERVALS,
  EXE,
  WARMUP_CONNECT_TIMEOUT_MS,
  appPage,
  cleanupAfterStartupFailure,
  connect,
  ebWebViewDir,
  pollUntil,
  roamingAppDataDir,
  tempDir,
  waitForPortClosed,
  type RunningProcess,
} from "./runtime";

const MAX_WARMUP_ATTEMPTS = 2;
const WARMUP_CLOSE_TIMEOUT_MS = 15_000;

async function runWarmupAttempt(workspace: string, attempt: number): Promise<void> {
  const roamingDir = roamingAppDataDir();
  if (roamingDir) {
    await rm(roamingDir, { recursive: true, force: true });
  }
  await waitForPortClosed(CDP_PORT);

  const startedAt = Date.now();
  const ebDir = ebWebViewDir();
  const ebState = ebDir && existsSync(ebDir) ? "exists" : "missing";
  console.log(
    `[e2e-native globalSetup] WebView2 ウォームアップ開始（attempt ${attempt}/${MAX_WARMUP_ATTEMPTS}, EBWebView=${ebState}）`,
  );

  const logs: string[] = [];
  const child: ChildProcess = spawn(EXE, [workspace], { stdio: ["ignore", "pipe", "pipe"] });
  const exitState: { value: string | null } = { value: null };
  child.on("exit", (code, signal) => {
    exitState.value = `code=${code} signal=${signal}`;
    logs.push(`exit: ${exitState.value}\n`);
  });
  child.on("error", (error) => {
    exitState.value = String(error);
    logs.push(`error: ${exitState.value}\n`);
  });
  child.stdout?.on("data", (chunk) => logs.push(String(chunk)));
  child.stderr?.on("data", (chunk) => logs.push(String(chunk)));

  const running: RunningProcess = { child, exited: () => exitState.value };
  try {
    running.browser = await connect(CDP_PORT, () => exitState.value, {
      timeoutMs: WARMUP_CONNECT_TIMEOUT_MS,
      pid: child.pid,
    });
    const connectMs = Date.now() - startedAt;
    const page = await appPage(running.browser, CDP_PORT, () => exitState.value);
    const closeBtn = page.locator(".window-btn--close");
    await closeBtn.waitFor({ state: "visible", timeout: 30_000 });

    // グレースフル終了で EBWebView プロファイルをクリーンにディスクへフラッシュする。
    await closeBtn.click();
    const closed = await pollUntil(() => exitState.value !== null, {
      timeoutMs: WARMUP_CLOSE_TIMEOUT_MS,
      intervals: DEFAULT_POLL_INTERVALS,
    });
    if (!closed || exitState.value !== "code=0 signal=null") {
      throw new Error(`ウォームアップの正常終了に失敗した（exit=${exitState.value ?? "timeout"}）`);
    }
    await running.browser.close().catch(() => {});
    await waitForPortClosed(CDP_PORT);

    const totalMs = Date.now() - startedAt;
    console.log(
      `[e2e-native globalSetup] WebView2 ウォームアップ完了（attempt ${attempt}/${MAX_WARMUP_ATTEMPTS}, connect=${connectMs}ms, total=${totalMs}ms, exit=${exitState.value}）`,
    );
  } catch (error) {
    let cleanupMessage: string | null = null;
    try {
      await cleanupAfterStartupFailure(running, { port: CDP_PORT, log: logs });
    } catch (err) {
      cleanupMessage = err instanceof Error ? err.message : String(err);
      logs.push(`[cleanup-error] ${cleanupMessage}\n`);
    }
    const logText = logs.join("").trim();
    const parts = [String(error)];
    if (cleanupMessage !== null) parts.push(`[cleanup failed] ${cleanupMessage}`);
    if (logText) parts.push(`--- quiet.log ---\n${logText}`);
    throw new Error(parts.join("\n"), { cause: error });
  }
}

export default async function globalSetup(): Promise<void> {
  if (!existsSync(EXE)) {
    throw new Error(`${EXE} がない。先に npm run e2e:native:build を実行する。`);
  }
  const workspace = await tempDir("quiet-e2e-warmup-");
  const attemptErrors: string[] = [];
  try {
    for (let attempt = 1; attempt <= MAX_WARMUP_ATTEMPTS; attempt++) {
      try {
        await runWarmupAttempt(workspace, attempt);
        return;
      } catch (error) {
        const message = `[attempt ${attempt}/${MAX_WARMUP_ATTEMPTS}] ${String(error)}`;
        attemptErrors.push(message);
        if (attempt < MAX_WARMUP_ATTEMPTS) {
          console.warn(
            `[e2e-native globalSetup] ウォームアップ失敗。完全クリーンアップ後に 1 回だけ再試行する:\n${message}`,
          );
        }
      }
    }
    throw new Error(
      `WebView2 ウォームアップが ${MAX_WARMUP_ATTEMPTS} 回とも失敗した\n${attemptErrors.join("\n\n")}`,
    );
  } finally {
    await rm(workspace, { recursive: true, force: true, maxRetries: 5 });
  }
}
