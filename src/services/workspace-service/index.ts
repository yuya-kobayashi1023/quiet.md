/**
 * Workspace service。
 *
 * ファイル一覧・フォルダツリー・Archive 状態を持つ（U-005 / U-024）。
 */

import * as native from "@/services/native-bridge";
import type {
  WorkspaceMetadata,
  WorkspaceSnapshot,
} from "@/domain/document/types";
import { Store } from "@/services/store";
export { buildTree, type TreeRow } from "./tree";

export interface WorkspaceState {
  snapshot: WorkspaceSnapshot | null;
  metadata: WorkspaceMetadata | null;
  activePath: string | null;
}

const EMPTY: WorkspaceState = { snapshot: null, metadata: null, activePath: null };

export class WorkspaceService {
  readonly store = new Store<WorkspaceState>(EMPTY);

  async open(path: string): Promise<WorkspaceSnapshot> {
    const result = await native.openWorkspace(path);
    const { metadata, ...snapshot } = result;
    this.store.set({ snapshot, metadata, activePath: null });
    return snapshot;
  }

  async refresh(): Promise<void> {
    const { snapshot } = this.store.get();
    if (!snapshot) return;
    const next = await native.listDocuments();
    this.store.set((prev) => ({ ...prev, snapshot: next }));
  }

  /**
   * Native 側で書き換わった metadata（Rename 後の archived / pinned / lastOpened 等）を読み直す。
   *
   * 呼ばずに `setActive` 等が動くと、store に残った古い metadata がそのまま
   * 保存されて Native 側の更新を上書きしてしまう。
   */
  async reloadMetadata(): Promise<void> {
    const metadata = await native.loadWorkspaceMetadata();
    this.store.set((prev) => ({ ...prev, metadata }));
  }

  setActive(path: string | null): void {
    this.store.set((prev) => ({ ...prev, activePath: path }));
    const { snapshot, metadata } = this.store.get();
    if (!snapshot || !metadata || !path) return;
    const doc = snapshot.documents.find((d) => d.path === path);
    if (!doc || metadata.lastOpened === doc.relativePath) return;
    const next = { ...metadata, lastOpened: doc.relativePath };
    this.store.set((prev) => ({ ...prev, metadata: next }));
    void native.saveWorkspaceMetadata(next).catch(() => {});
  }

  isArchived(relativePath: string): boolean {
    return this.store.get().metadata?.archived.includes(relativePath) ?? false;
  }

  /**
   * 論理 Archive。ファイルは移動しない（U-005）。
   *
   * まとめて選択した行にも同じ経路を使うので、1 件でも一覧で渡す（ADR-024 §10）。
   */
  async setArchived(relativePaths: string[], archived: boolean): Promise<void> {
    const metadata = await native.setArchived(relativePaths, archived);
    this.store.set((prev) => ({ ...prev, metadata }));
  }

  isPinned(relativePath: string): boolean {
    return this.store.get().metadata?.pinned.includes(relativePath) ?? false;
  }

  /** ピン止め（ADR-020）。Archive とは独立した flag。 */
  async setPinned(relativePaths: string[], pinned: boolean): Promise<void> {
    const metadata = await native.setPinned(relativePaths, pinned);
    this.store.set((prev) => ({ ...prev, metadata }));
  }

  toggleFolder(folderPath: string): void {
    const { metadata } = this.store.get();
    if (!metadata) return;
    const expanded = metadata.expandedFolders.includes(folderPath);
    const next = {
      ...metadata,
      expandedFolders: expanded
        ? metadata.expandedFolders.filter((p) => p !== folderPath)
        : [...metadata.expandedFolders, folderPath],
    };
    this.store.set((prev) => ({ ...prev, metadata: next }));
    void native.saveWorkspaceMetadata(next).catch(() => {});
  }
}

export const workspaceService = new WorkspaceService();
