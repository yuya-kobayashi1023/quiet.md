// 一時的な診断（後で消す）
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "./fixtures";

test("diag watcher events", async ({ app, workspace }) => {
  await app.openNote("note.md");
  await app.page.evaluate(async () => {
    const w = window as unknown as { __TAURI_INTERNALS__: any; __ev: unknown[] };
    w.__ev = [];
    const id = w.__TAURI_INTERNALS__.transformCallback((e: { payload: unknown }) => w.__ev.push(e.payload));
    await w.__TAURI_INTERNALS__.invoke("plugin:event|listen", { event: "quiet://file-change", target: { kind: "Any" }, handler: id });
  });
  console.log("workspace", workspace);
  await writeFile(path.join(workspace, "note.md"), "# Note\n\nchanged outside\n");
  await writeFile(path.join(workspace, "other.md"), "new\n");
  await expect.poll(() => app.page.evaluate(() => (window as any).__ev.length), { timeout: 8000 }).toBeGreaterThan(0).catch(() => {});
  console.log("events", JSON.stringify(await app.page.evaluate(() => (window as any).__ev)));
  console.log("rows", await app.page.locator(".tree-label").allTextContents());
});
