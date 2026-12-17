/**
 * 実アプリ用の fixture。
 *
 * テストごとに
 * 1. 一時フォルダへ Workspace を作る
 * 2. E2E 用 identifier（`com.quiet-md.e2e`）の App data を消す（前のテストの Recent や設定を持ち越さない）
 * 3. その Workspace を引数にして Quiet を起動する（ADR-013 の CLI 引数）
 * 4. WebView2 の CDP へ Playwright をつなぐ
 *
 * identifier を本番と分けているので、手元で動かしても普段使いの Quiet の設定や
 * single instance とはぶつからない。
 *
 * テストは利用者が使っている画面のフォーカスを奪わない（AUTO-110、G-027）。
 * - 窓は `tauri.e2e.conf.json` の `focus: false` と作業域の外の位置で開き、前面に出さない
 * - 入力・クリックは CDP（Input.dispatchKeyEvent / dispatchMouseEvent / imeSetComposition）でページへ直接送る。
 *   OS のキー入力・クリップボード・`bringToFront` は使わない
 * - Playwright は CDP でページの focus を模すので、窓が前面に無くても DOM の focus と入力は届く
 * - 「Window を前面に出す」振る舞いは、アプリがページに残す前面化要求の回数（`focusRequests`）で確かめる
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Browser, Page } from "@playwright/test";
import { expect, QuietApp, test as base } from "../e2e/fixtures";
import {
  CDP_PORT,
  EXE,
  IDENTIFIER,
  type RunningProcess,
  appPage,
  appPages,
  cleanupAfterStartupFailure,
  connect,
  forceKill,
  gracefulClose,
  tempDir,
  waitForPortClosed,
} from "./runtime";

export { tempDir };

/**
 * アプリが「この Window を前面に出す」と決めた回数（`src-tauri/src/window_focus.rs`）。
 * E2E の設定では OS の前面化をせず、ページにこの回数だけを残す。
 */
export function focusRequests(page: Page): Promise<number> {
  return page.evaluate(() => (window as { __quietFocusRequests?: number }).__quietFocusRequests ?? 0);
}

export interface NativeFixtures {
  /** テスト用の Workspace（一時フォルダ）。中身は `workspaceFiles` で決める。 */
  workspace: string;
  /** Workspace に置くファイル。相対パス → 中身（Buffer なら BOM や改行コードをそのまま書く）。 */
  workspaceFiles: Record<string, string | Buffer>;
  /** Workspace 履歴へ事前に積んでおく追加 Workspace（フォルダ名 → 中身）。 */
  extraWorkspaces: Record<string, Record<string, string | Buffer>>;
  /** 追加 Workspace の実パス（フォルダ名 → フルパス）。 */
  extraWorkspacePaths: Record<string, string>;
  /** 起動中の Quiet が持つ全 Window（Page）を返す。 */
  windows: () => Page[];
  app: QuietApp;
  /**
   * 動いている Quiet を強制終了し（クラッシュ相当）、App data を消さずに同じ Workspace で起動し直す。
   * 返る QuietApp は新しいプロセスのもの。
   */
  crashAndRelaunch: () => Promise<QuietApp>;
  /**
   * 終了後にテストデータを用意し、起動し直す。`target` を渡すとそのパスを引数にして起動する
   * （エクスプローラーでのダブルクリックと同じ）。渡さなければ前回の Workspace / ノートを開き直す。
   */
  restart: (exit: "close" | "crash", prepare?: () => Promise<void>, target?: string) => Promise<QuietApp>;
  /**
   * 動いている Quiet に、エクスプローラーから開いたのと同じ形でパスを渡す。
   * 2 つめのプロセスを引数つきで起動し、single instance が既存のプロセスへ渡して終わるのを待つ。
   */
  openExternally: (target: string) => Promise<void>;
  /** E2E 用 identifier の App data（recovery snapshot などが入る）。 */
  appData: string;
}

interface Running extends RunningProcess {
  app: QuietApp;
  browser: Browser;
}

type Starting = RunningProcess & { app?: QuietApp };

interface LaunchState {
  active?: Starting;
  closing: boolean;
  cleanup?: Promise<void>;
}

type NativeSession = Pick<NativeFixtures, "app" | "windows" | "crashAndRelaunch" | "restart" | "openExternally">;

/** Quiet を起動して Window へつなぎ、Sidebar の一覧が出るまで待つ。 */
async function launch(
  state: LaunchState, workspace: string, log: string[], target: string | null = workspace,
): Promise<Running> {
  await waitForPortClosed(CDP_PORT);
  if (state.closing) throw new Error("テスト終了後の再起動を中止しました");
  const child: ChildProcess = spawn(EXE, target ? [target] : [], { stdio: ["ignore", "pipe", "pipe"] });
  let exit: string | null = null;
  child.on("exit", (code, signal) => {
    exit = `code=${code} signal=${signal}`;
    log.push(`exit: ${exit}\n`);
  });
  child.on("error", (error) => (exit = String(error)));
  child.stdout?.on("data", (chunk) => log.push(String(chunk)));
  child.stderr?.on("data", (chunk) => log.push(String(chunk)));
  // 再起動中にテストが時間切れになると、launch の完了前に teardown が始まる（#110）。
  const running: Starting = { child, exited: () => exit };
  state.active = running;
  try {
    running.browser = await connect(CDP_PORT, () => exit, { pid: child.pid });
    const page = await appPage(running.browser, CDP_PORT, () => exit);
    running.app = new QuietApp(page);
    // 設定の復元前にも Rail は描画される。開閉を操作する前に、設定読込後に開く
    // 起動先（引数なしの再起動では前回の Workspace）が現在位置に現れるまで待つ。
    await expect(running.app.breadcrumb).toContainText(path.basename(target ?? workspace), { timeout: 30_000 });
    // Workspace を指定して起動したときは、文書を開かずに一覧だけが出る。
    // 初回は Rail に畳まれている（ADR-030）。起動し直したときは前回の開閉を引き継ぐ。
    const expand = page.getByRole("button", { name: "サイドバーを開く" });
    await expect(expand.or(running.app.tree)).toBeVisible({ timeout: 30_000 });
    if (await expand.isVisible()) await running.app.expandSidebar();
    await expect(running.app.notesSection).toBeVisible();
    return { child, exited: running.exited, browser: running.browser, app: running.app };
  } catch (error) {
    // teardown によるページ切断なら、後続テストを巻き込む二重掃除をしない。
    if (state.closing) throw error;
    let cleanupMessage: string | null = null;
    try {
      state.cleanup = cleanupAfterStartupFailure(running, { port: CDP_PORT, log });
      await state.cleanup;
    } catch (err) {
      cleanupMessage = err instanceof Error ? err.message : String(err);
      log.push(`[cleanup-error] ${cleanupMessage}\n`);
    } finally {
      state.active = undefined;
      state.cleanup = undefined;
    }
    if (cleanupMessage !== null) {
      throw new Error(`${String(error)}\n[cleanup failed] ${cleanupMessage}`, { cause: error });
    }
    throw error;
  }
}

export const test = base.extend<NativeFixtures & { _session: NativeSession }>({
  workspaceFiles: [{ "note.md": "# Note\n\nfirst line\n" }, { option: true }],
  extraWorkspaces: [{}, { option: true }],

  workspace: async ({ workspaceFiles }, use) => {
    const root = await tempDir("quiet-e2e-");
    for (const [relative, content] of Object.entries(workspaceFiles)) {
      const file = path.join(root, relative);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, content);
    }
    await use(root);
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  },

  extraWorkspacePaths: async ({ extraWorkspaces }, use) => {
    const entries = Object.entries(extraWorkspaces);
    if (entries.length === 0) {
      await use({});
      return;
    }
    const baseDir = await tempDir("quiet-e2e-extra-");
    const paths: Record<string, string> = {};
    for (const [name, files] of entries) {
      const dir = path.join(baseDir, name);
      await mkdir(dir, { recursive: true });
      for (const [relative, content] of Object.entries(files)) {
        const file = path.join(dir, relative);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, content);
      }
      paths[name] = dir;
    }
    await use(paths);
    await rm(baseDir, { recursive: true, force: true, maxRetries: 5 });
  },

  _session: async ({ workspace, extraWorkspacePaths }, use, testInfo) => {
    if (!existsSync(EXE)) {
      throw new Error(`${EXE} がない。先に npm run e2e:native:build を実行する。`);
    }
    const appData = process.env.APPDATA;
    if (appData) {
      const dataDir = path.join(appData, IDENTIFIER);
      await rm(dataDir, { recursive: true, force: true });
      const extraEntries = Object.entries(extraWorkspacePaths);
      if (extraEntries.length > 0) {
        await mkdir(dataDir, { recursive: true });
        await writeFile(
          path.join(dataDir, "settings.json"),
          JSON.stringify({
            workspaces: extraEntries.map(([name, wsPath], index) => ({
              path: wsPath,
              name,
              openedAt: Date.now() - (index + 1) * 60_000,
            })),
          }),
        );
      }
    }

    const logs: string[] = [];
    const state: LaunchState = { closing: false };
    try {
      let running = await launch(state, workspace, logs);
      const crashAndRelaunch = async () => {
        // taskkill /F はクラッシュと同じく、終了時の保存も後片付けも走らせない。
        await forceKill(running, { port: CDP_PORT });
        logs.push("--- crash & relaunch ---\n");
        running = await launch(state, workspace, logs);
        return running.app;
      };
      const restart: NativeFixtures["restart"] = async (exit, prepare, target) => {
        const current = running;
        if (exit === "close") {
          await current.app.page.locator(".window-btn--close").click();
          await expect.poll(current.exited, { timeout: 15_000 }).toBe("code=0 signal=null");
          await waitForPortClosed(CDP_PORT);
        } else {
          await forceKill(current, { port: CDP_PORT });
        }
        logs.push(`--- ${exit} & restart ---\n`);
        await prepare?.();
        running = await launch(state, workspace, logs, target ?? null);
        return running.app;
      };
      const openExternally = async (target: string) => {
        const second = spawn(EXE, [target], { stdio: ["ignore", "pipe", "pipe"] });
        second.stdout?.on("data", (chunk) => logs.push(`[second] ${String(chunk)}`));
        second.stderr?.on("data", (chunk) => logs.push(`[second] ${String(chunk)}`));
        const code = await new Promise<number | null>((resolve, reject) => {
          second.on("exit", resolve);
          second.on("error", reject);
        });
        logs.push(`--- open externally: ${target} (exit ${code}) ---\n`);
        // 2 つめのプロセスは Window を作らずに引数を渡して終わる（ADR-013）。
        expect(code).toBe(0);
        expect(running.exited()).toBeNull();
      };
      await use({
        app: running.app,
        windows: () => appPages(running.browser),
        crashAndRelaunch,
        restart,
        openExternally,
      });
      state.closing = true;
      if (testInfo.status !== testInfo.expectedStatus && state.active?.app && !state.cleanup) {
        await testInfo.attach("screenshot", {
          body: await state.active.app.page.screenshot().catch(() => Buffer.alloc(0)),
          contentType: "image/png",
        });
      }
    } finally {
      try {
        state.closing = true;
        if (state.cleanup) await state.cleanup;
        else if (state.active) await gracefulClose(state.active, { port: CDP_PORT, log: logs });
      } finally {
        await testInfo.attach("quiet.log", { body: logs.join("") });
      }
    }
  },

  app: async ({ _session }, use) => use(_session.app),
  windows: async ({ _session }, use) => use(_session.windows),
  crashAndRelaunch: async ({ _session }, use) => use(_session.crashAndRelaunch),
  restart: async ({ _session }, use) => use(_session.restart),
  openExternally: async ({ _session }, use) => use(_session.openExternally),

  // oxlint-disable-next-line no-empty-pattern -- Playwright は依存 fixture が無くても第 1 引数の分割代入を要求する。
  appData: async ({}, use) => {
    await use(path.join(process.env.APPDATA ?? "", IDENTIFIER));
  },
});

export { expect };
