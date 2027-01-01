/**
 * 遅延読み込みする画面・操作だけが使う Native command の wrapper（docs/knowledge/lazy-loading-entry-budget.md）。
 *
 * `native-bridge/index.ts` は保存・起動経路が使うため Entry JS に入る。
 * 検索・PDF・外部リンク・サイドバー操作・画像貼り付け専用の wrapper はここへ分け、
 * Entry JS（G-010）を圧迫しない。
 */

import type {
  DocumentSummary,
  SavedImage,
  SearchQuery,
  SearchResults,
} from "@/domain/document/types";
import { invoke, isNative } from "./index";

export const createDocument = (input: { directory?: string; filename?: string }) =>
  invoke<DocumentSummary>("create_document", { input });
export const duplicateDocument = (path: string) => invoke<string>("duplicate_document", { path });
export const revealInFileManager = (path: string) => invoke<void>("reveal_in_file_manager", { path });

export const searchWorkspace = (query: SearchQuery) =>
  invoke<SearchResults>("search_workspace", { query });

export const savePastedImage = (notePath: string, filename: string, dataBase64: string) =>
  invoke<SavedImage>("save_pasted_image", { notePath, filename, dataBase64 });

export const revealPath = (path: string) => invoke<void>("reveal_path", { path });
export const openPdf = (path: string) => invoke<void>("open_pdf", { path });
export const openExternal = (url: string) => invoke<void>("open_external", { url });
export const openInNewWindow = (path: string) => invoke<void>("open_in_new_window", { path });
export const openWorkspaceInNewWindow = (path: string) =>
  invoke<void>("open_workspace_in_new_window", { path });
export const exportPdf = (path: string) => invoke<void>("export_pdf", { path });

export async function chooseWorkspace(): Promise<string | null> {
  if (!isNative()) return null;
  const { open } = await import("@tauri-apps/plugin-dialog");
  const result = await open({ directory: true, multiple: false });
  return typeof result === "string" ? result : null;
}

export async function chooseMarkdownFile(): Promise<string | null> {
  if (!isNative()) return null;
  const { open } = await import("@tauri-apps/plugin-dialog");
  const result = await open({
    multiple: false,
    filters: [{ name: "Markdown", extensions: ["md", "markdown"] }],
  });
  return typeof result === "string" ? result : null;
}

export async function saveAsPdf(defaultName: string): Promise<string | null> {
  if (!isNative()) return null;
  const { save } = await import("@tauri-apps/plugin-dialog");
  const result = await save({
    defaultPath: defaultName,
    filters: [{ name: "PDF", extensions: ["pdf"] }],
  });
  return result ?? null;
}
