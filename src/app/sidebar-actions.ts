/**
 * サイドバーの右クリックメニューから選んだ操作と、新規作成・ファイルやフォルダを選んで開く操作。
 *
 * 操作するまで要らないので、Entry JS に入れず遅延読み込みする
 * （docs/knowledge/lazy-loading-entry-budget.md）。App はアイドル時とメニューを開くときに先読みし、
 * 操作を選んだときに呼ぶ。状態は持たず、App から受け取った関数だけを使う。
 */

import type { ShowToast } from "@/ui/components/Banner";
import type { DocumentSummary } from "@/domain/document/types";
import { parentOf, type RecentFile } from "@/domain/document/recents";
import type { WorkspaceEntry } from "@/domain/document/workspaces";
import { NativeError } from "@/domain/document/errors";
import { documentService } from "@/services/document-service";
import { settingsService } from "@/services/settings-service";
import { workspaceService } from "@/services/workspace-service";
import * as deferredNative from "@/services/native-bridge/deferred";
import * as native from "@/services/native-bridge";

export interface SidebarActionDeps {
  showToast: ShowToast;
  notifyQuiet: (msg: string, cue?: string | true, paths?: readonly string[]) => void;
  openDocument: (doc: DocumentSummary) => Promise<boolean>;
  openHistory: () => void;
  beginRename: (title: string) => void;
  openPath: (path: string) => Promise<boolean>;
  openWorkspacePath: (path: string) => Promise<void>;
  /** 無くなっていた Workspace を履歴から外して知らせる。扱えたら true（ADR-016 §8）。 */
  forgetMissingWorkspace: (entry: WorkspaceEntry, error: unknown) => boolean;
  clearSelection: () => void;
}

export async function newNote(deps: SidebarActionDeps): Promise<void> {
  if (!workspaceService.store.get().snapshot) {
    deps.showToast({ urgency: "action_required", message: "先に Workspace を開いてください" });
    return;
  }
  try {
    if (!(await documentService.flush())) return;
    const doc = await deferredNative.createDocument({});
    await workspaceService.refresh();
    if (!(await deps.openDocument(doc))) return;
    // 作成直後は Rename 状態に入る（interactions.md §4）。
    deps.beginRename(doc.title);
  } catch (error) {
    deps.showToast({
      urgency: "action_required",
      message: error instanceof NativeError ? error.message : "作成できません",
    });
  }
}

/** ファイルを選んで開く。Workspace の外でもよい（U-001）。 */
export async function openFile(deps: SidebarActionDeps): Promise<void> {
  const path = await deferredNative.chooseMarkdownFile();
  if (!path) return;
  try {
    await deps.openPath(path);
  } catch (error) {
    deps.showToast({
      urgency: "action_required",
      message: error instanceof NativeError ? error.message : "ファイルを開けません",
    });
  }
}

export async function openWorkspace(deps: SidebarActionDeps): Promise<void> {
  const path = await deferredNative.chooseWorkspace();
  if (!path) return;
  try {
    await deps.openWorkspacePath(path);
  } catch (error) {
    deps.showToast({
      urgency: "action_required",
      message: error instanceof NativeError ? error.message : "フォルダを開けません",
    });
  }
}

/**
 * Workspace 履歴の行を開く（ADR-016）。
 *
 * 無くなっていたらその場で履歴から外す。Recent の行と同じ扱い。
 */
export async function openWorkspaceEntry(deps: SidebarActionDeps, entry: WorkspaceEntry): Promise<void> {
  try {
    await deps.openWorkspacePath(entry.path);
  } catch (error) {
    if (deps.forgetMissingWorkspace(entry, error)) return;
    deps.showToast({
      urgency: "action_required",
      message: error instanceof NativeError ? error.message : "フォルダを開けません",
    });
  }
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
        await openWorkspaceEntry(deps, entry);
        break;
      case "open-new-window":
        await deferredNative.openWorkspaceInNewWindow(entry.path);
        break;
      case "copy-path":
        await copyPath(deps, entry.path);
        break;
      case "reveal":
        await deferredNative.revealPath(entry.path);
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
        await deferredNative.openInNewWindow(doc.path);
        break;
      case "rename":
        if (await deps.openDocument(doc)) deps.beginRename(doc.title);
        break;
      case "history":
        // 今開いている文書なら開き直さない。開き直すと保存を挟み、自動保存オフの未保存稿を原本に書いてしまう
        // （競合・保存エラーの間は保存できず一覧も開けない）。履歴は原本を変えずに見られる。
        if (documentService.session?.path === doc.path || (await deps.openDocument(doc))) deps.openHistory();
        break;
      case "duplicate": {
        const duplicatedPath = await deferredNative.duplicateDocument(doc.path);
        await workspaceService.refresh();
        deps.notifyQuiet(`${doc.filename} を複製しました`, undefined, [duplicatedPath]);
        break;
      }
      case "copy-path":
        await copyPath(deps, doc.path, [doc.path]);
        break;
      case "reveal":
        await deferredNative.revealInFileManager(doc.path);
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
        await deferredNative.openInNewWindow(file.path);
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
        await deferredNative.revealInFileManager(file.path);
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
