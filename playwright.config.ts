import { defineConfig, devices } from "@playwright/test";

/**
 * E2E（ブラウザ + メモリ IO）。
 *
 * `npm run dev` と同じ vite dev server に対して UI の流れを確かめる。
 * ファイル IO は `browser-fallback.ts` のメモリ実装なので、ページを読み込むたびに初期状態へ戻る。
 * テストごとに新しい page（= 新しい JS 実行環境）を使うため、テスト間で状態は共有されない。
 */
const PORT = 5173;

export default defineConfig({
  testDir: "e2e",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: 0,
  workers: process.env.CI ? 4 : undefined,
  reporter: process.env.CI
    ? [["list"], ["html", { open: "never" }], ["github"]]
    : [["list"]],
  use: {
    baseURL: `http://localhost:${PORT}`,
    viewport: { width: 1280, height: 800 },
    locale: "ja-JP",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "retain-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 800 } } }],
  webServer: {
    command: `npx vite --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}`,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
