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
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium, type Browser, type Page } from "@playwright/test";
import { expect, QuietApp, test as base } from "../e2e/fixtures";

const IDENTIFIER = "com.quiet-md.e2e";
const EXE = path.resolve("src-tauri/target/debug/quiet-md.exe");
/**
 * WebView2 の DevTools Protocol の口。`tauri.e2e.conf.json` の `additionalBrowserArgs` と揃える。
 * テストは直列（workers: 1）なので固定でよい。
 */
const CDP_PORT = 9223;

/** CDP の `/json/list` が返す 1 件。 */
interface CdpTarget {
  type: string;
  url: string;
}

/** アプリの本体ページの URL（`tauri build` の frontendDist は Windows では http://tauri.localhost から配る）。 */
const APP_URL = /^https?:\/\/tauri\.localhost\//;

async function cdpTargets(port: number): Promise<CdpTarget[] | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`);
    return res.ok ? ((await res.json()) as CdpTarget[]) : null;
  } catch {
    return null;
  }
}

/**
 * アプリの本体ページが CDP の target に現れてから接続する。
 *
 * `/json/version` は WebView2 の environment ができた時点で応答するが、wry はその後に
 * controller を作って最初の画面へ遷移する。その前に connectOverCDP すると、Playwright が
 * 後から現れるページを取りこぼすことがある（run 49693843897 の「Window が見つからない」）。
 * 待つのは時間ではなく「type が page で URL がアプリのもの」という状態（G-028）。
 */
async function connect(port: number, exited: () => string | null): Promise<Browser> {
  const endpoint = `http://127.0.0.1:${port}`;
  let last: CdpTarget[] | null = null;
  try {
    await expect
      .poll(
        async () => {
          const exit = exited();
          if (exit) throw new Error(`Quiet が終了した（${exit}）`);
          last = await cdpTargets(port);
          return last?.some((t) => t.type === "page" && APP_URL.test(t.url)) ?? false;
        },
        { timeout: 30_000, intervals: [50, 100, 150, 250], message: "WebView2 にアプリのページが現れない" },
      )
      .toBe(true);
  } catch (error) {
    throw new Error(`${String(error)}\n/json/list: ${JSON.stringify(last)}`, { cause: error });
  }
  return chromium.connectOverCDP(endpoint);
}

async function cdpAlive(port: number): Promise<boolean> {
  try {
    return (await fetch(`http://127.0.0.1:${port}/json/version`)).ok;
  } catch {
    return false;
  }
}

/**
 * 前のテストのアプリが CDP の口を閉じるまで待つ。
 * WebView2 は子プロセス（msedgewebview2.exe）が口を持つので、親を止めてもすぐには閉じない。
 */
async function waitForPortClosed(port: number): Promise<void> {
  await expect
    .poll(() => cdpAlive(port), {
      timeout: 30_000,
      intervals: [50, 100, 150, 250],
      message: "前のテストの WebView2 が残っている",
    })
    .toBe(false);
}

/** アプリの本体ページ（index.html）一覧。DevTools などの補助ページは除く。 */
function appPages(browser: Browser): Page[] {
  return browser
    .contexts()
    .flatMap((context) => context.pages())
    .filter((page) => !page.url().startsWith("devtools://") && page.url() !== "about:blank");
}

/** 最初の本体ページが現れるまで待つ。アプリが落ちたらすぐ止め、見つからなければ CDP の target 一覧を出す。 */
async function appPage(browser: Browser, port: number, exited: () => string | null): Promise<Page> {
  let found: Page | undefined;
  try {
    await expect
      .poll(
        () => {
          const exit = exited();
          if (exit) throw new Error(`Quiet が終了した（${exit}）`);
          found = appPages(browser)[0];
          return found !== undefined;
        },
        { timeout: 30_000, intervals: [50, 100, 150, 250], message: "Quiet の Window が見つからない" },
      )
      .toBe(true);
  } catch (error) {
    const targets = await cdpTargets(port);
    throw new Error(`${String(error)}\n/json/list: ${JSON.stringify(targets)}`, { cause: error });
  }
  return found!;
}

/**
 * アプリが「この Window を前面に出す」と決めた回数（`src-tauri/src/window_focus.rs`）。
 * E2E の設定では OS の前面化をせず、ページにこの回数だけを残す。
 */
export function focusRequests(page: Page): Promise<number> {
  return page.evaluate(() => (window as { __quietFocusRequests?: number }).__quietFocusRequests ?? 0);
}

/**
 * 一時フォルダを作り、実パスで返す。CI の tmpdir は 8.3 形式（`C:\Users\RUNNER~1\…`）なので、
 * そのまま設定の Workspace 履歴へ書くと、アプリが正規化した長いパスと一致しない。
 * 実際の履歴はアプリが正規化したパスで積まれるので、テストもそれにそろえる（fs/promises の realpath は realpath.native と同じく長い名前へ展開する）。
 */
export async function tempDir(prefix: string): Promise<string> {
  return realpath(await mkdtemp(path.join(tmpdir(), prefix)));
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

interface Running {
  app: QuietApp;
  browser: Browser;
  child: ChildProcess;
  exited: () => string | null;
}

type NativeSession = Pick<NativeFixtures, "app" | "windows" | "crashAndRelaunch" | "restart" | "openExternally">;

/** Quiet を起動して Window へつなぎ、Sidebar の一覧が出るまで待つ。 */
async function launch(workspace: string | null, log: string[]): Promise<Running> {
  await waitForPortClosed(CDP_PORT);
  const child: ChildProcess = spawn(EXE, workspace ? [workspace] : [], { stdio: ["ignore", "pipe", "pipe"] });
  let exit: string | null = null;
  child.on("exit", (code, signal) => {
    exit = `code=${code} signal=${signal}`;
    log.push(`exit: ${exit}\n`);
  });
  child.on("error", (error) => (exit = String(error)));
  child.stdout?.on("data", (chunk) => log.push(String(chunk)));
  child.stderr?.on("data", (chunk) => log.push(String(chunk)));
  const running = { child, exited: () => exit } as Running;
  try {
    running.browser = await connect(CDP_PORT, () => exit);
    const page = await appPage(running.browser, CDP_PORT, () => exit);
    running.app = new QuietApp(page);
    // Workspace を指定して起動したときは、文書を開かずに一覧だけが出る。
    // 初回は Rail に畳まれている（ADR-030）。起動し直したときは前回の開閉を引き継ぐ。
    const expand = page.getByRole("button", { name: "サイドバーを開く" });
    await expect(expand.or(running.app.tree)).toBeVisible({ timeout: 30_000 });
    if (await expand.isVisible()) await running.app.expandSidebar();
    await expect(running.app.notesSection).toBeVisible();
    return running;
  } catch (error) {
    await kill(running);
    throw error;
  }
}

/** WebView2 の子プロセスごと止め、CDP の口が閉じるまで待つ。 */
async function kill(running: Running): Promise<void> {
  await running.browser?.close().catch(() => {});
  if (running.child.pid && running.exited() === null) {
    spawnSync("taskkill", ["/pid", String(running.child.pid), "/T", "/F"]);
  }
  await waitForPortClosed(CDP_PORT);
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
    let running: Running | undefined;
    try {
      running = await launch(workspace, logs);
      const crashAndRelaunch = async () => {
        // taskkill /F はクラッシュと同じく、終了時の保存も後片付けも走らせない。
        await kill(running!);
        logs.push("--- crash & relaunch ---\n");
        running = await launch(workspace, logs);
        return running.app;
      };
      const restart: NativeFixtures["restart"] = async (exit, prepare, target) => {
        const current = running!;
        if (exit === "close") {
          await current.app.page.locator(".window-btn--close").click();
          await expect.poll(current.exited, { timeout: 15_000 }).toBe("code=0 signal=null");
          await waitForPortClosed(CDP_PORT);
        } else {
          await kill(current);
        }
        logs.push(`--- ${exit} & restart ---\n`);
        await prepare?.();
        running = await launch(target ?? null, logs);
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
        expect(running!.exited()).toBeNull();
      };
      await use({
        app: running.app,
        windows: () => appPages(running!.browser),
        crashAndRelaunch,
        restart,
        openExternally,
      });
      if (testInfo.status !== testInfo.expectedStatus) {
        await testInfo.attach("screenshot", {
          body: await running.app.page.screenshot().catch(() => Buffer.alloc(0)),
          contentType: "image/png",
        });
      }
    } finally {
      await testInfo.attach("quiet.log", { body: logs.join("") });
      if (running) await kill(running);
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
