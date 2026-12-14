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
      has: this.page.getByRole("button", { name: "Archive", exact: true }),
    });
  }

  get archiveToggle(): Locator {
    return this.page.getByRole("button", { name: "Archive", exact: true });
  }

  /** Sidebar の Notes 区分（Workspace の行は含まない）。 */
  get notesSection(): Locator {
    return this.tree.locator(".tree-section").filter({
      has: this.page.getByRole("heading", { name: "Notes", exact: true }),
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

  viewTab(name: "Write" | "Split" | "Read"): Locator {
    return this.page.getByRole("tablist", { name: "表示モード" }).getByRole("tab", { name });
  }

  get preview(): Locator {
    return this.page.locator(".preview");
  }

  get toast(): Locator {
    return this.page.getByRole("status").filter({ hasText: /\S/ });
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

  /** 本文の内容を置き換える。 */
  async replaceBody(text: string): Promise<void> {
    await this.editor.click();
    await this.page.keyboard.press("Control+A");
    await this.page.keyboard.insertText(text);
  }
}

export const test = base.extend<{ app: QuietApp }>({
  app: async ({ page }, use) => {
    await page.goto("/");
    const app = new QuietApp(page);
    // 起動時はブラウザ用フォールバックの `/notes` が開き、最後に開いた文書が出る。
    await expect(app.editor).toBeVisible();
    await expect(app.breadcrumb).toContainText("designing-quieter-software.md");
    await use(app);
  },
});

export { expect };
