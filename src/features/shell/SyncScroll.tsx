/**
 * Split の scroll 同期（ADR-012）を遅延読み込みするための入れ物。
 *
 * `useSyncScroll` は Split でしか使わないので、Entry JS に入れない
 * （docs/knowledge/lazy-loading-entry-budget.md）。App は Split のときだけこれを描く。
 * 描画するものは無い。
 */

import { useSyncScroll } from "./use-sync-scroll";

type Props = Parameters<typeof useSyncScroll>[0];

export function SyncScroll(props: Props): null {
  useSyncScroll(props);
  return null;
}
