/**
 * E2E の共通部品。
 *
 * `app` fixture はアプリを開き、ブラウザ用フォールバックの Workspace（`/notes`）が
 * 読み込まれて最後に開いていた文書が表示されるまで待つ。
 *
 * 固定時間の待ちは使わない。待つのは常に「画面がこうなるまで」（web-first assertion）。
 */
import { test as base, expect, type Locator, type Page } from "@playwright/test";

export class QuietApp {
  constructor(readonly page: Page) {}

  /** Sidebar の Notes / Workspace 部分。 */
  get tree(): Locator {
    return this.page.getByRole("navigation", { name: "ファイル" });
  }

  /** Sidebar 下端の Archive 区分（ADR-023）。 */
  get archiveSection(): Locator {
    return this.page.locator(".sidebar-dock").filter({
      has: this.page.getByRole("button", { name: "アーカイブ", exact: true }),
    });
  }

  get archiveToggle(): Locator {
    return this.page.getByRole("button", { name: "アーカイブ", exact: true });
  }

  /** Sidebar の Notes 区分（Workspace の行は含まない）。 */
  get notesSection(): Locator {
    return this.tree.locator(".tree-section").filter({
      has: this.page.getByRole("heading", { name: "ノート", exact: true }),
    });
  }

  /** Notes 区分のファイル行。 */
  noteRow(filename: string): Locator {
    return this.rowIn(this.notesSection, filename);
  }

  /** Archive 区分のファイル行。 */
  archiveRow(filename: string): Locator {
    return this.rowIn(this.archiveSection, filename);
  }

  /**
   * ファイル行。Dirty dot が出ると行の accessible name に dot の説明も入るので、
   * 名前ではなくファイル名の表示で絞る。
   */
  private rowIn(scope: Locator, filename: string): Locator {
    return scope.locator(".tree-row--file").filter({
      has: this.page.locator(".tree-label").getByText(filename, { exact: true }),
    });
  }

  /** CodeMirror の編集面。 */
  get editor(): Locator {
    return this.page.getByRole("textbox", { name: "Markdown エディタ" });
  }

  get titleInput(): Locator {
    return this.page.getByRole("textbox", { name: "ファイル名" });
  }

  get dirtyDot(): Locator {
    return this.page.getByRole("img", { name: "未保存の変更があります" });
  }

  get breadcrumb(): Locator {
    return this.page.getByRole("navigation", { name: "現在位置" });
  }

  /** Write の tab は選んだ編集方式（Live / Source）の名前で出る（ADR-030）。 */
  viewTab(name: "Live" | "Source" | "Split" | "Read"): Locator {
    return this.page.getByRole("tablist", { name: "表示モード" }).getByRole("tab", { name });
  }

  /** Front Matter の要約ボタン。 */
  get metadataSummary(): Locator {
    return this.page.getByRole("button", { name: "メタデータ", exact: true });
  }

  /** 初回は Rail に畳まれている（ADR-030）。ファイル一覧を使うテストのために開く。 */
  async expandSidebar(): Promise<void> {
    await this.page.getByRole("button", { name: "サイドバーを開く" }).click();
    await expect(this.tree).toBeVisible();
  }

  /** Write の編集方式を Source（ソース編集）へ切り替える。 */
  async useSourceEditing(): Promise<void> {
    await this.viewTab("Live").click();
    await this.page.getByRole("group", { name: "編集方式" }).getByRole("button", { name: /ソース編集/ }).click();
    await expect(this.viewTab("Source")).toHaveAttribute("aria-selected", "true");
  }

  get preview(): Locator {
    return this.page.locator(".preview");
  }

  get toast(): Locator {
    return this.page.locator('.toast[role="status"]');
  }

  /** 視覚ノイズを出さずに支援技術へ伝える単一ライブリージョン（ADR-036 §2.3）。 */
  get srStatus(): Locator {
    return this.page.locator('.sr-only[role="status"]');
  }

  /** Status bar 端（集中表示時は Top bar 端）の約 2 秒一時インジケータ（ADR-036 §2.1）。 */
  get statusCue(): Locator {
    return this.page.locator(".status-cue");
  }

  get palette(): Locator {
    return this.page.getByRole("dialog", { name: "コマンドパレット" });
  }

  get toc(): Locator {
    return this.page.getByRole("dialog", { name: "目次" });
  }

  /** Sidebar の行を開き、その文書が表示されるまで待つ。 */
  async openNote(filename: string): Promise<void> {
    await this.noteRow(filename).click();
    await expect(this.breadcrumb).toContainText(filename);
  }

  /** 本文の末尾へカーソルを置く。 */
  async focusEditorEnd(): Promise<void> {
    await this.editor.click();
    await this.page.keyboard.press("Control+End");
  }

  /** 設定画面で自動保存を切り替え、変更前後の状態を確認する。 */
  async setAutosave(enabled: boolean): Promise<void> {
    await this.page.getByRole("button", { name: "設定" }).click();
    const toggle = this.page.getByRole("switch", { name: "自動保存" });
    await expect(toggle).toHaveAttribute("aria-checked", String(!enabled));
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-checked", String(enabled));
    await this.page.keyboard.press("Escape");
    await expect(toggle).toHaveCount(0);
  }

  /** 本文の内容を置き換える。 */
  async replaceBody(text: string): Promise<void> {
    await this.editor.click();
    await this.page.keyboard.press("Control+A");
    await this.page.keyboard.insertText(text);
  }
}

/**
 * ページの時計を止める。約 2 秒で消える静かな通知（`srStatus` / `statusCue`）と Toast は、
 * 遅いランナーだと確かめる前に消えるので、操作の前に止め、消えるところは `page.clock.runFor` で進める。
 */
export async function pauseClock(page: Page): Promise<void> {
  await page.clock.install({ time: new Date("2026-12-01T09:00:00") });
  await page.clock.pauseAt(new Date("2026-12-01T10:00:00"));
}

/** ブラウザ版の保存先で書き込みエラーを再現する。null で解除する。 */
export async function setSaveError(page: Page, code: string | null): Promise<void> {
  await page.evaluate((value) => {
    const { __quietFallback } = window as unknown as {
      __quietFallback: { setSaveError: (code: string | null) => void };
    };
    __quietFallback.setSaveError(value);
  }, code);
}

type NoticeWindow = Window & { __quietNotices: string[] };

/** 一瞬だけ出た通知（Toast・banner・Status bar の合図・支援技術向けの文）も残らず記録する。 */
export async function watchNotices(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as NoticeWindow;
    w.__quietNotices = [];
    const record = () => {
      for (const el of document.querySelectorAll('.toast, .status-cue, [role="alert"], [role="status"]')) {
        const text = el.textContent?.trim();
        if (text) w.__quietNotices.push(text);
      }
    };
    new MutationObserver(record).observe(document.body, { subtree: true, childList: true, characterData: true });
  });
}

export const notices = (page: Page) => page.evaluate(() => [...(window as unknown as NoticeWindow).__quietNotices]);
export const clearNotices = (page: Page) =>
  page.evaluate(() => {
    (window as unknown as NoticeWindow).__quietNotices.length = 0;
  });

export const test = base.extend<{ app: QuietApp }>({
  app: async ({ page }, use) => {
    await page.goto("/");
    const app = new QuietApp(page);
    // 起動時はブラウザ用フォールバックの `/notes` が開き、最後に開いた文書が出る。
    await expect(app.editor).toBeVisible();
    await expect(app.breadcrumb).toContainText("designing-quieter-software.md");
    await app.expandSidebar();
    await use(app);
  },
});

export { expect };
