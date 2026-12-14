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
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium, type Browser, type Page } from "@playwright/test";
import { expect, QuietApp, test as base } from "../e2e/fixtures";

const IDENTIFIER = "com.quiet-md.e2e";
const EXE = path.resolve("src-tauri/target/debug/quiet-md.exe");

/** 空いている TCP ポート。CDP の待ち受けに使う。 */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
  });
}

/** CDP の口が開くまで待つ。固定時間ではなく、応答が返るまで問い合わせる。 */
async function connect(port: number): Promise<Browser> {
  const endpoint = `http://127.0.0.1:${port}`;
  await expect
    .poll(
      async () => {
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

    const port = await freePort();
    const child: ChildProcess = spawn(EXE, [workspace], {
      env: {
        ...process.env,
        WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const log: string[] = [];
    child.stdout?.on("data", (chunk) => log.push(String(chunk)));
    child.stderr?.on("data", (chunk) => log.push(String(chunk)));

    let browser: Browser | undefined;
    let page: Page;
    try {
      browser = await connect(port);
      page = await appPage(browser);
      const app = new QuietApp(page);
      // Workspace を指定して起動したときは、文書を開かずに一覧だけが出る。
      await expect(app.notesSection).toBeVisible({ timeout: 30_000 });
      await use(app);
      if (testInfo.status !== testInfo.expectedStatus) {
        await testInfo.attach("screenshot", {
          body: await page.screenshot().catch(() => Buffer.alloc(0)),
          contentType: "image/png",
        });
      }
    } finally {
      if (log.length > 0) await testInfo.attach("quiet.log", { body: log.join("") });
      await browser?.close().catch(() => {});
      child.kill();
    }
  },
});

export { expect };
