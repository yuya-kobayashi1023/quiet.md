/**
 * 変更履歴の command（ADR-037 §4）。
 *
 * 使うのは比べる画面（遅延読み込み）だけなので、起動時の Entry JS に入れない（G-010）。
 */
import type { DiskRevision, HistoryContent, HistoryList } from "@/domain/document/types";
import { invoke } from "./index";

/** その文書の版と、破棄した本文の退避。新しい順。 */
export const listHistory = (path: string) => invoke<HistoryList>("list_history", { path });

export const readHistoryVersion = (path: string, id: string) =>
  invoke<HistoryContent>("read_history_version", { path, id });

/** 「戻す」の前に、ディスクの今の内容を版に残す。残せなければ reject する（呼び出し元は戻さない）。 */
export const keepRestoreVersion = (path: string, expected: DiskRevision) =>
  invoke<void>("keep_restore_version", { path, expected });
