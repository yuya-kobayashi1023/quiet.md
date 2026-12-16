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
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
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

/** CDP の口が開くまで待つ。固定時間ではなく、応答が返るまで問い合わせる。 */
async function connect(port: number, exited: () => string | null): Promise<Browser> {
  const endpoint = `http://127.0.0.1:${port}`;
  await expect
    .poll(
      async () => {
        const exit = exited();
        if (exit) throw new Error(`Quiet が終了した（${exit}）`);
        try {
          return (await fetch(`${endpoint}/json/version`)).ok;
        } catch {
          return false;
        }
      },
      { timeout: 30_000, message: "WebView2 の DevTools Protocol に接続できない" },
    )
    .toBe(true);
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
    .poll(() => cdpAlive(port), { timeout: 30_000, message: "前のテストの WebView2 が残っている" })
    .toBe(false);
}

/** アプリの本体ページ（index.html）。DevTools などの補助ページは除く。 */
async function appPage(browser: Browser): Promise<Page> {
  let found: Page | undefined;
  await expect
    .poll(
      () => {
        found = browser
          .contexts()
          .flatMap((context) => context.pages())
          .find((page) => !page.url().startsWith("devtools://") && page.url() !== "about:blank");
        return found !== undefined;
      },
      { timeout: 30_000, message: "Quiet の Window が見つからない" },
    )
    .toBe(true);
  return found!;
}

export interface NativeFixtures {
  /** テスト用の Workspace（一時フォルダ）。中身は `workspaceFiles` で決める。 */
  workspace: string;
  /** Workspace に置くファイル。相対パス → 中身（Buffer なら BOM や改行コードをそのまま書く）。 */
  workspaceFiles: Record<string, string | Buffer>;
  app: QuietApp;
}

export const test = base.extend<NativeFixtures>({
  workspaceFiles: [{ "note.md": "# Note\n\nfirst line\n" }, { option: true }],

  workspace: async ({ workspaceFiles }, use) => {
    const root = await mkdtemp(path.join(tmpdir(), "quiet-e2e-"));
    for (const [relative, content] of Object.entries(workspaceFiles)) {
      const file = path.join(root, relative);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, content);
    }
    await use(root);
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  },

  app: async ({ workspace }, use, testInfo) => {
    if (!existsSync(EXE)) {
      throw new Error(`${EXE} がない。先に npm run e2e:native:build を実行する。`);
    }
    const appData = process.env.APPDATA;
    if (appData) await rm(path.join(appData, IDENTIFIER), { recursive: true, force: true });

    await waitForPortClosed(CDP_PORT);
    const child: ChildProcess = spawn(EXE, [workspace], { stdio: ["ignore", "pipe", "pipe"] });
    let exit: string | null = null;
    child.on("exit", (code, signal) => (exit = `code=${code} signal=${signal}`));
    child.on("error", (error) => (exit = String(error)));
    const log: string[] = [];
    child.stdout?.on("data", (chunk) => log.push(String(chunk)));
    child.stderr?.on("data", (chunk) => log.push(String(chunk)));

    let browser: Browser | undefined;
    let page: Page;
    try {
      browser = await connect(CDP_PORT, () => exit);
      page = await appPage(browser);
      const app = new QuietApp(page);
      // Workspace を指定して起動したときは、文書を開かずに一覧だけが出る。
      // 初回は Rail に畳まれている（ADR-030）ので開いてから確かめる。
      await expect(page.getByRole("button", { name: "サイドバーを開く" })).toBeVisible({ timeout: 30_000 });
      await app.expandSidebar();
      await expect(app.notesSection).toBeVisible();
      await use(app);
      if (testInfo.status !== testInfo.expectedStatus) {
        await testInfo.attach("screenshot", {
          body: await page.screenshot().catch(() => Buffer.alloc(0)),
          contentType: "image/png",
        });
      }
    } finally {
      await testInfo.attach("quiet.log", { body: `exit: ${exit ?? "running"}\n${log.join("")}` });
      await browser?.close().catch(() => {});
      // WebView2 の子プロセスごと止める。
      if (child.pid && exit === null) spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"]);
      await waitForPortClosed(CDP_PORT);
    }
  },
});

export { expect };
