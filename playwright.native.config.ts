import { defineConfig } from "@playwright/test";

/**
 * E2E（実アプリ + 実ファイル IO）。Windows 専用。
 *
 * `npm run e2e:native:build` で作ったデバッグ版の Quiet を起動し、WebView2 の
 * DevTools Protocol（CDP）へ Playwright をつなぐ。ブラウザ版の E2E（`playwright.config.ts`）
 * では確かめられない、ディスク上のファイルの中身・改行コード・外部変更の検知を見る。
 *
 * アプリは 1 つの Window を持つ 1 プロセスなので、テストは直列に回す。
 */
export default defineConfig({
  testDir: "e2e-native",
  globalSetup: "./e2e-native/global-setup.ts",
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: 0,
  timeout: 60_000,
  reporter: process.env.CI
    ? [["list"], ["html", { open: "never", outputFolder: "playwright-report-native" }], ["github"]]
    : [["list"]],
  outputDir: "test-results-native",
  use: {
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
});
