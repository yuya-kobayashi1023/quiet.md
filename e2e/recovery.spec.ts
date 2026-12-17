/**
 * Crash recovery の復元 UI（acceptance-criteria.md O / ADR-035）。
 *
 * ブラウザ版には前回のプロセスが無いので、`window.__quietFallback.seedRecovery` で
 * 「前回クラッシュして snapshot が残った」状態を作ってから文書を開く（開発サーバーでだけ生える）。
 * クラッシュそのものとディスクの中身は `e2e-native/recovery.spec.ts` が見る。
 */
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

const PATH = "/notes/scratch.md";
const RECOVERED = "scratch\n\nrecovered line";

interface Fallback {
  seedRecovery: (path: string, content: string) => void;
  recoveryState: () => { live: { path: string }[]; discarded: { path: string }[] };
}

async function seed(page: Page): Promise<void> {
  await page.evaluate(
    ([path, text]) =>
      (window as unknown as { __quietFallback: Fallback }).__quietFallback.seedRecovery(path!, text!),
    [PATH, RECOVERED],
  );
}

async function recovery(page: Page) {
  return page.evaluate(() =>
    (window as unknown as { __quietFallback: Fallback }).__quietFallback.recoveryState(),
  );
}

test("AC-O-1 AC-O-2: snapshot が残った文書を開くと復元のバナーを出し、続けると保存して snapshot を消す", async ({ app, page }) => {
  // ふだんの画面には何も出ない。
  await expect(page.getByRole("alert")).toHaveCount(0);
  await seed(page);
  await app.openNote("scratch.md");

  const banner = page.getByRole("alert");
  await expect(banner).toContainText("前回保存されなかった変更を復元しました");
  await expect(app.editor).toContainText("recovered line");
  await expect(app.dirtyDot).toBeVisible();

  await banner.getByRole("button", { name: "復元した内容で続ける" }).click();
  await expect(banner).toHaveCount(0);
  // 自動保存で書かれて dot が消える。
  await expect(app.dirtyDot).toHaveCount(0);
  await expect.poll(async () => (await recovery(page)).live).toEqual([]);

  // 開き直すと、保存した本文がそのまま出て、バナーは出ない。
  await app.openNote("editor-principles.md");
  await app.openNote("scratch.md");
  await expect(app.editor).toContainText("recovered line");
  await expect(banner).toHaveCount(0);
});

test("AC-O-1: 復元を断るとファイルの内容に戻り、Toast から取り消せる", async ({ app, page }) => {
  await seed(page);
  await app.openNote("scratch.md");
  const banner = page.getByRole("alert");
  await expect(banner).toBeVisible();

  await banner.getByRole("button", { name: "ファイルの内容に戻す" }).click();
  await expect(banner).toHaveCount(0);
  await expect(app.editor).not.toContainText("recovered line");
  await expect(app.dirtyDot).toHaveCount(0);
  const state = await recovery(page);
  expect(state.live).toEqual([]);
  expect(state.discarded.map((s) => s.path)).toEqual([PATH]);

  await app.toast.getByRole("button", { name: "元に戻す" }).click();
  await expect(banner).toContainText("前回保存されなかった変更を復元しました");
  await expect(app.editor).toContainText("recovered line");
});

test("AC-O-2: 復元スナップショットの更新失敗は 3 秒後も消えないバナーで知らせ、原本保存を止めない", async ({
  page,
}) => {
  await page.clock.install({ time: new Date("2026-12-17T09:00:00Z") });
  await page.goto("/");
  await expect(page.getByRole("textbox", { name: "Markdown エディタ" })).toBeVisible();
  await page.getByRole("button", { name: "サイドバーを開く" }).click();
  await seed(page);
  await page
    .getByRole("navigation", { name: "ファイル" })
    .locator(".tree-row--file")
    .filter({ has: page.locator(".tree-label").getByText("scratch.md", { exact: true }) })
    .click();

  await page.clock.pauseAt(new Date("2026-12-17T10:00:00Z"));
  await page.evaluate(() => {
    (
      window as unknown as {
        __quietFallback: { setRecoveryWriteError: (code: string | null) => void };
      }
    ).__quietFallback.setRecoveryWriteError("IO_ERROR");
  });

  const banner = page.getByRole("alert");
  await banner.getByRole("button", { name: "復元した内容で続ける" }).click();
  await expect(banner).toHaveCount(0);

  const editor = page.getByRole("textbox", { name: "Markdown エディタ" });
  await editor.click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(" + saved");
  await page.keyboard.press("Control+s");

  await expect(banner).toContainText("復元用の控えを更新できませんでした");
  await expect(page.getByRole("img", { name: "未保存の変更があります" })).toHaveCount(0);

  // 3 秒以上経過してもバナーは自動消滅しない。
  await page.clock.runFor(10_000);
  await expect(banner).toContainText("復元用の控えを更新できませんでした");

  await banner.getByRole("button", { name: "閉じる" }).click();
  await expect(banner).toHaveCount(0);
});
