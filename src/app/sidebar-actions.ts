/**
 * サイドバーの右クリックメニューから選んだ操作。
 *
 * メニューを開くまで要らないので、Entry JS に入れず遅延読み込みする
 * （docs/knowledge/lazy-loading-entry-budget.md）。App はメニューを開くときに先読みし、
 * 操作を選んだときに呼ぶ。状態は持たず、App から受け取った関数だけを使う。
 */

import type { ShowToast } from "@/ui/components/Banner";
import type { DocumentSummary } from "@/domain/document/types";
import { parentOf, type RecentFile } from "@/domain/document/recents";
import type { WorkspaceEntry } from "@/domain/document/workspaces";
import { NativeError } from "@/domain/document/errors";
import { settingsService } from "@/services/settings-service";
import { workspaceService } from "@/services/workspace-service";
import * as native from "@/services/native-bridge";

export interface SidebarActionDeps {
  showToast: ShowToast;
  notifyQuiet: (msg: string, cue?: string | true, paths?: readonly string[]) => void;
  openDocument: (doc: DocumentSummary) => Promise<boolean>;
  beginRename: (title: string) => void;
  openPath: (path: string) => Promise<boolean>;
  openWorkspacePath: (path: string) => Promise<void>;
  openWorkspaceEntry: (entry: WorkspaceEntry) => Promise<void>;
  clearSelection: () => void;
}

async function copyPath(
  deps: SidebarActionDeps,
  text: string,
  paths?: readonly string[],
): Promise<void> {
  await navigator.clipboard.writeText(text);
  deps.notifyQuiet("パスをコピーしました", true, paths);
}

export async function runWorkspaceAction(
  deps: SidebarActionDeps,
  action: string,
  entry: WorkspaceEntry,
): Promise<void> {
  const { showToast } = deps;
  try {
    switch (action) {
      case "open":
        await deps.openWorkspaceEntry(entry);
        break;
      case "open-new-window":
        await native.openWorkspaceInNewWindow(entry.path);
        break;
      case "copy-path":
        await copyPath(deps, entry.path);
        break;
      case "reveal":
        await native.revealPath(entry.path);
        break;
      case "forget":
        settingsService.forgetWorkspace(entry.path);
        break;
    }
  } catch (error) {
    showToast({
      urgency: "action_required",
      message: error instanceof NativeError ? error.message : "操作に失敗しました",
    });
  }
}

export async function runFileAction(
  deps: SidebarActionDeps,
  action: string,
  doc: DocumentSummary,
): Promise<void> {
  const { showToast } = deps;
  try {
    switch (action) {
      case "open":
        await deps.openDocument(doc);
        break;
      case "open-new-window":
        await native.openInNewWindow(doc.path);
        break;
      case "rename":
        if (await deps.openDocument(doc)) deps.beginRename(doc.title);
        break;
      case "duplicate": {
        const duplicatedPath = await native.duplicateDocument(doc.path);
        await workspaceService.refresh();
        deps.notifyQuiet(`${doc.filename} を複製しました`, undefined, [duplicatedPath]);
        break;
      }
      case "copy-path":
        await copyPath(deps, doc.path, [doc.path]);
        break;
      case "reveal":
        await native.revealInFileManager(doc.path);
        break;
      case "archive":
        await workspaceService.setArchived([doc.relativePath], true);
        showToast({
          urgency: "action_required",
          message: `${doc.filename} をアーカイブしました`,
          actions: [
            {
              label: "元に戻す",
              onClick: () => void workspaceService.setArchived([doc.relativePath], false),
            },
          ],
        });
        break;
      case "restore":
        await workspaceService.setArchived([doc.relativePath], false);
        deps.notifyQuiet(`${doc.filename} を戻しました`, undefined, [doc.relativePath]);
        break;
      case "pin":
        await workspaceService.setPinned([doc.relativePath], true);
        deps.notifyQuiet(`${doc.filename} をピン止めしました`, undefined, [doc.relativePath]);
        break;
      case "unpin":
        await workspaceService.setPinned([doc.relativePath], false);
        deps.notifyQuiet(`${doc.filename} のピン止めを外しました`, undefined, [doc.relativePath]);
        break;
    }
  } catch (error) {
    showToast({
      urgency: "action_required",
      message: error instanceof NativeError ? error.message : "操作に失敗しました",
    });
  }
}

/**
 * まとめて選択した行への操作（ADR-024 §7）。
 *
 * 対象はその操作で実際に変わる行だけに絞る。アーカイブ済みと未アーカイブが混ざった
 * 選択でも、Undo が触っていない行まで戻してしまうことがない。
 */
export async function runMultiAction(
  deps: SidebarActionDeps,
  action: string,
  paths: string[],
): Promise<void> {
  const { showToast } = deps;
  try {
    switch (action) {
      case "archive": {
        const targets = paths.filter((path) => !workspaceService.isArchived(path));
        await workspaceService.setArchived(targets, true);
        showToast({
          urgency: "action_required",
          message: `${targets.length} 件をアーカイブしました`,
          actions: [
            {
              label: "元に戻す",
              onClick: () => void workspaceService.setArchived(targets, false),
            },
          ],
        });
        break;
      }
      case "restore": {
        const targets = paths.filter((path) => workspaceService.isArchived(path));
        await workspaceService.setArchived(targets, false);
        deps.notifyQuiet(`${targets.length} 件を戻しました`, undefined, targets);
        break;
      }
      case "pin": {
        const targets = paths.filter((path) => !workspaceService.isPinned(path));
        await workspaceService.setPinned(targets, true);
        deps.notifyQuiet(`${targets.length} 件をピン止めしました`, undefined, targets);
        break;
      }
      case "unpin": {
        const targets = paths.filter((path) => workspaceService.isPinned(path));
        await workspaceService.setPinned(targets, false);
        deps.notifyQuiet(`${targets.length} 件のピン止めを外しました`, undefined, targets);
        break;
      }
      case "copy-path": {
        const documents = workspaceService.store.get().snapshot?.documents ?? [];
        const full = paths.flatMap((path) => {
          const doc = documents.find((d) => d.relativePath === path);
          return doc ? [doc.path] : [];
        });
        await copyPath(deps, full.join("\n"), paths);
        break;
      }
    }
    // どの操作でも選択は解除する（ADR-024 §4）。「選択を解除」はこれだけを行う。
    deps.clearSelection();
  } catch (error) {
    showToast({
      urgency: "action_required",
      message: error instanceof NativeError ? error.message : "操作に失敗しました",
    });
  }
}

/** Recent の行を開く。無くなっていたらその場で履歴から外す（ADR-013）。 */
export async function openRecent(deps: SidebarActionDeps, file: RecentFile): Promise<void> {
  const { showToast } = deps;
  try {
    await deps.openPath(file.path);
  } catch (error) {
    if (error instanceof NativeError && error.code === "NOT_FOUND") {
      settingsService.forgetRecent(file.path);
      showToast({
        urgency: "action_required",
        message: `${file.filename} が見つかりません。履歴から削除しました`,
      });
      return;
    }
    showToast({
      urgency: "action_required",
      message: error instanceof NativeError ? error.message : "ファイルを開けません",
    });
  }
}

export async function runRecentAction(
  deps: SidebarActionDeps,
  action: string,
  file: RecentFile,
): Promise<void> {
  const { showToast } = deps;
  try {
    switch (action) {
      case "open":
        await openRecent(deps, file);
        break;
      case "open-new-window":
        await native.openInNewWindow(file.path);
        break;
      case "open-folder": {
        await deps.openWorkspacePath(parentOf(file.path));
        await deps.openPath(file.path);
        break;
      }
      case "copy-path":
        await copyPath(deps, file.path, [file.path]);
        break;
      case "reveal":
        // Reveal は Workspace 内か、明示的に開いたファイルにしか使えない。
        // 行を操作した時点で明示的な選択なので、ここで許可を取る。
        await native.allowSingleFile(file.path);
        await native.revealInFileManager(file.path);
        break;
      case "forget":
        settingsService.forgetRecent(file.path);
        break;
    }
  } catch (error) {
    showToast({
      urgency: "action_required",
      message: error instanceof NativeError ? error.message : "操作に失敗しました",
    });
  }
}
