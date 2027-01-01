/**
 * IME 変換が自動保存（700ms）をまたぐ場合の確定・取消と、変換中の F8 / F9 / Enter の実アプリ検証（#80）。
 *
 * WebView2 の CDP（Input.imeSetComposition / Input.insertText）で合成入力を流し、
 * 実ファイル上の最終バイト列（UTF-8 BOM・CRLF・UTF-8 本文）を照合する（G-006 / G-029）。
 * 本物の Windows Microsoft IME による変換候補操作・F8/F9・Enter 確定は
 * `.specs/quality/test-strategy.md` §5 の実機確認で別途補う。
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "./fixtures";

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const BASE_CRLF = "# IME note\r\n\r\nfirst line\r\n";
const LIST_CRLF = "- 項目\r\n- A";

const bomBytes = (text: string) => Buffer.concat([UTF8_BOM, Buffer.from(text, "utf8")]);

test.describe("IME 変換が自動保存（700ms）をまたぐ場合の実ファイルバイト列（#80）", () => {
  test.use({
    workspaceFiles: {
      "ime-crlf.md": bomBytes(BASE_CRLF),
    },
  });

  test("AC-C-2 AC-J-3 AC-J-9 AC-J-10: 先行追記 A の自動保存が IME 変換中（700ms 超）に完了し、確定「漢字」後の最終バイト列（BOM・CRLF）が一致する", async ({
    app,
    workspace,
  }) => {
    const file = path.join(workspace, "ime-crlf.md");
    await app.openNote("ime-crlf.md");
    await expect(app.page.getByRole("contentinfo")).toContainText("CRLF");
    await app.focusEditorEnd();

    const cdp = await app.page.context().newCDPSession(app.page);
    await app.page.clock.install({ time: new Date("2026-12-01T09:00:00") });
    await app.page.clock.pauseAt(new Date("2026-12-01T10:00:00"));

    // 1. 確定した追記 A を入れ、自動保存の 700ms 前に IME 変換を開始する。
    await app.page.keyboard.type("A");
    await expect(app.dirtyDot).toBeVisible();
    expect(await readFile(file)).toEqual(bomBytes(BASE_CRLF));

    await cdp.send("Input.imeSetComposition", { text: "かんじ", selectionStart: 3, selectionEnd: 3 });
    await expect(app.editor).toContainText("Aかんじ");

    // 2. 700ms をまたいで変換を保持する。ディスクには A だけが届き、未確定文字は混じらない。
    await app.page.clock.runFor(1_000);
    await expect.poll(() => readFile(file)).toEqual(bomBytes(`${BASE_CRLF}A`));
    await expect(app.editor).toContainText("Aかんじ");
    await expect(app.dirtyDot).toBeVisible();

    // 3. 「漢字」で確定し、ディスクの中身→点が消えた順（G-029）で最終バイト列を照合する。
    await cdp.send("Input.insertText", { text: "漢字" });
    await expect
      .poll(
        async () => {
          await app.page.clock.runFor(1_000);
          return readFile(file);
        },
        { timeout: 10_000 },
      )
      .toEqual(bomBytes(`${BASE_CRLF}A漢字`));
    await expect
      .poll(
        async () => {
          await app.page.clock.runFor(1_000);
          return app.dirtyDot.count();
        },
        { timeout: 10_000 },
      )
      .toBe(0);
    await expect(app.dirtyDot).toHaveCount(0);
    await expect(app.page.getByRole("alert")).toHaveCount(0);
    await expect(app.editor.locator(".cm-line").last()).toHaveText("A漢字");

    const finalBytes = await readFile(file);
    expect([...finalBytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(finalBytes).toEqual(bomBytes(`${BASE_CRLF}A漢字`));
  });

  test("AC-C-2 AC-J-3 AC-J-9 AC-J-10: 先行追記 A の自動保存が IME 変換中（700ms 超）に完了し、取消後は A のバイト列のまま差分が残らない", async ({
    app,
    workspace,
  }) => {
    const file = path.join(workspace, "ime-crlf.md");
    await app.openNote("ime-crlf.md");
    await expect(app.page.getByRole("contentinfo")).toContainText("CRLF");
    await app.focusEditorEnd();

    const cdp = await app.page.context().newCDPSession(app.page);
    await app.page.clock.install({ time: new Date("2026-12-01T09:00:00") });
    await app.page.clock.pauseAt(new Date("2026-12-01T10:00:00"));

    // 1. 確定した追記 A の直後に IME 変換を開始し、700ms の自動保存をまたぐ。
    await app.page.keyboard.type("A");
    await expect(app.dirtyDot).toBeVisible();
    expect(await readFile(file)).toEqual(bomBytes(BASE_CRLF));

    await cdp.send("Input.imeSetComposition", { text: "かんじ", selectionStart: 3, selectionEnd: 3 });
    await expect(app.editor).toContainText("Aかんじ");

    await app.page.clock.runFor(1_000);
    await expect.poll(() => readFile(file)).toEqual(bomBytes(`${BASE_CRLF}A`));
    await expect(app.editor).toContainText("Aかんじ");
    await expect(app.dirtyDot).toBeVisible();

    // 2. 変換を取り消すと A のまま clean に戻り、未確定文字が残らない。
    await cdp.send("Input.imeSetComposition", { text: "", selectionStart: 0, selectionEnd: 0 });
    await expect
      .poll(
        async () => {
          await app.page.clock.runFor(1_000);
          return app.dirtyDot.count();
        },
        { timeout: 10_000 },
      )
      .toBe(0);
    await expect.poll(() => readFile(file)).toEqual(bomBytes(`${BASE_CRLF}A`));
    await expect(app.dirtyDot).toHaveCount(0);
    await expect(app.page.getByRole("alert")).toHaveCount(0);
    await expect(app.editor.locator(".cm-line").last()).toHaveText("A");

    // 3. 取消後の追記 B も通常どおり保存され、BOM・CRLF を保ったまま「かんじ」が復活しない。
    await app.page.keyboard.type("B");
    await expect(app.dirtyDot).toBeVisible();
    await expect
      .poll(
        async () => {
          await app.page.clock.runFor(1_000);
          return readFile(file);
        },
        { timeout: 10_000 },
      )
      .toEqual(bomBytes(`${BASE_CRLF}AB`));
    await expect
      .poll(
        async () => {
          await app.page.clock.runFor(1_000);
          return app.dirtyDot.count();
        },
        { timeout: 10_000 },
      )
      .toBe(0);
    await expect(app.dirtyDot).toHaveCount(0);
    await expect(app.page.getByRole("alert")).toHaveCount(0);

    const finalBytes = await readFile(file);
    expect([...finalBytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(finalBytes).toEqual(bomBytes(`${BASE_CRLF}AB`));
  });
});

test.describe("実アプリ WebView2 の IME 変換中 F8 / F9 / Enter（G-019 / #80）", () => {
  test.use({
    workspaceFiles: {
      "list-crlf.md": bomBytes(LIST_CRLF),
    },
  });

  test("AC-Q-9 AC-C-2 AC-J-3 AC-J-9 AC-J-10: 変換中の F8・F9・Enter でモード切替や余分な改行が起きず、確定後の実ファイルバイト列が一致する", async ({
    app,
    workspace,
  }) => {
    const file = path.join(workspace, "list-crlf.md");
    await app.openNote("list-crlf.md");
    await app.focusEditorEnd();

    const cdp = await app.page.context().newCDPSession(app.page);
    await cdp.send("Input.imeSetComposition", { text: "かんじ", selectionStart: 3, selectionEnd: 3 });
    await expect(app.editor).toContainText("- Aかんじ");

    await app.page.evaluate(() => {
      const w = window as unknown as { __nativeImeKeys?: Array<{ key: string; prevented: boolean }> };
      w.__nativeImeKeys = [];
      window.addEventListener("keydown", (event) => {
        w.__nativeImeKeys?.push({ key: event.key, prevented: event.defaultPrevented });
      });
    });

    await app.page.keyboard.press("F8");
    await app.page.keyboard.press("F9");
    const pressed = await app.page.evaluate(
      () => (window as unknown as { __nativeImeKeys: Array<{ key: string; prevented: boolean }> }).__nativeImeKeys,
    );
    expect(pressed.filter((e) => e.key === "F8" || e.key === "F9")).toEqual([
      { key: "F8", prevented: false },
      { key: "F9", prevented: false },
    ]);

    const syntheticResults = await app.page.evaluate(() => {
      const target = document.querySelector<HTMLElement>('.cm-content[contenteditable="true"]')!;
      const out: Array<{ label: string; prevented: boolean }> = [];
      for (const [label, init] of [
        ["isComposing:F8", { key: "F8", isComposing: true }],
        ["isComposing:F9", { key: "F9", isComposing: true }],
        ["isComposing:Enter", { key: "Enter", isComposing: true }],
        ["keyCode229:F8", { key: "F8", keyCode: 229 }],
        ["keyCode229:F9", { key: "F9", keyCode: 229 }],
        ["keyCode229:Enter", { key: "Enter", keyCode: 229 }],
      ] as const) {
        const ev = new KeyboardEvent("keydown", {
          key: init.key,
          bubbles: true,
          cancelable: true,
          isComposing: "isComposing" in init ? init.isComposing : false,
        });
        if ("keyCode" in init) Object.defineProperty(ev, "keyCode", { value: init.keyCode });
        target.dispatchEvent(ev);
        out.push({ label, prevented: ev.defaultPrevented });
      }
      return out;
    });

    for (const result of syntheticResults) {
      expect(result.prevented, result.label).toBe(false);
    }
    await expect(app.page.locator(".cm-line.cm-focus-dim")).toHaveCount(0);
    await expect(app.page.locator(".cm-editor.cm-typewriter")).toHaveCount(0);

    // 確定して自動保存されるのを、G-029 の因果順（点が出た→ディスク確認→点が消えた）で待つ。
    await cdp.send("Input.insertText", { text: "漢字" });
    await expect(app.dirtyDot).toBeVisible();
    await expect.poll(() => readFile(file)).toEqual(bomBytes(`${LIST_CRLF}漢字`));
    await expect(app.dirtyDot).toHaveCount(0);
    await expect(app.page.getByRole("alert")).toHaveCount(0);

    await expect(app.editor.locator(".cm-line")).toHaveCount(2);
    await expect(app.editor.locator(".cm-line").last()).toHaveText("- A漢字");
    expect(await readFile(file)).toEqual(bomBytes(`${LIST_CRLF}漢字`));
  });
});
