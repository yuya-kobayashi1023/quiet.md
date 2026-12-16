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

/** アプリの本体ページ（index.html）一覧。DevTools などの補助ページは除く。 */
function appPages(browser: Browser): Page[] {
  return browser
    .contexts()
    .flatMap((context) => context.pages())
    .filter((page) => !page.url().startsWith("devtools://") && page.url() !== "about:blank");
}

/** 最初の本体ページが現れるまで待つ。 */
async function appPage(browser: Browser): Promise<Page> {
  let found: Page | undefined;
  await expect
    .poll(
      () => {
        found = appPages(browser)[0];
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
  /** Workspace 履歴へ事前に積んでおく追加 Workspace（フォルダ名 → 中身）。 */
  extraWorkspaces: Record<string, Record<string, string | Buffer>>;
  /** 追加 Workspace の実パス（フォルダ名 → フルパス）。 */
  extraWorkspacePaths: Record<string, string>;
  /** 起動中の Quiet が持つ全 Window（Page）を返す。 */
  windows: () => Page[];
  app: QuietApp;
}

export const test = base.extend<NativeFixtures & { _browser: Browser }>({
  workspaceFiles: [{ "note.md": "# Note\n\nfirst line\n" }, { option: true }],
  extraWorkspaces: [{}, { option: true }],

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

  extraWorkspacePaths: async ({ extraWorkspaces }, use) => {
    const entries = Object.entries(extraWorkspaces);
    if (entries.length === 0) {
      await use({});
      return;
    }
    const baseDir = await mkdtemp(path.join(tmpdir(), "quiet-e2e-extra-"));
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

  _browser: async ({ workspace, extraWorkspacePaths }, use, testInfo) => {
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

    await waitForPortClosed(CDP_PORT);
    const child: ChildProcess = spawn(EXE, [workspace], { stdio: ["ignore", "pipe", "pipe"] });
    let exit: string | null = null;
    child.on("exit", (code, signal) => (exit = `code=${code} signal=${signal}`));
    child.on("error", (error) => (exit = String(error)));
    const log: string[] = [];
    child.stdout?.on("data", (chunk) => log.push(String(chunk)));
    child.stderr?.on("data", (chunk) => log.push(String(chunk)));

    let browser: Browser | undefined;
    try {
      browser = await connect(CDP_PORT, () => exit);
      await use(browser);
    } finally {
      await testInfo.attach("quiet.log", { body: `exit: ${exit ?? "running"}\n${log.join("")}` });
      await browser?.close().catch(() => {});
      // WebView2 の子プロセスごと止める。
      if (child.pid && exit === null) spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"]);
      await waitForPortClosed(CDP_PORT);
    }
  },

  windows: async ({ _browser }, use) => {
    await use(() => appPages(_browser));
  },

  app: async ({ _browser }, use, testInfo) => {
    const page = await appPage(_browser);
    const app = new QuietApp(page);
    // Workspace を指定して起動したときは、文書を開かずに一覧だけが出る。
    // 初回は Rail に畳まれている（ADR-030）ので開いてから確かめる。
    await expect(page.getByRole("button", { name: "サイドバーを開く" })).toBeVisible({ timeout: 30_000 });
    await app.expandSidebar();
    await expect(app.notesSection).toBeVisible();
    try {
      await use(app);
    } finally {
      if (testInfo.status !== testInfo.expectedStatus) {
        await testInfo.attach("screenshot", {
          body: await page.screenshot().catch(() => Buffer.alloc(0)),
          contentType: "image/png",
        });
      }
    }
  },
});

export { expect };
