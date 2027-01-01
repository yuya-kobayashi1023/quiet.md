/**
 * 遅延読み込みする画面だけが使うアイコン（Preview のコピー・検索バー・設定・編集方式の選択）。
 *
 * icons.tsx は起動時に読むモジュールなので、そこに置くと使わないアイコンまで Entry JS に入る
 * （docs/knowledge/lazy-loading-entry-budget.md）。起動時の画面で使うアイコンは icons.tsx に置く。
 */

import { box, type IconProps } from "./icons";

export const CopyIcon = ({ className }: IconProps) => (
  <svg {...box} className={className}>
    <rect x="5.5" y="5.5" width="8" height="8" rx="1" />
    <path d="M3.5 10.5v-7h7" />
  </svg>
);

export const ArrowUpIcon = ({ className }: IconProps) => (
  <svg {...box} className={className}>
    <path d="M8 12.5v-9M4.5 7 8 3.5 11.5 7" />
  </svg>
);

export const ArrowDownIcon = ({ className }: IconProps) => (
  <svg {...box} className={className}>
    <path d="M8 3.5v9M4.5 9 8 12.5 11.5 9" />
  </svg>
);

export const FileIcon = ({ className }: IconProps) => (
  <svg {...box} className={className}>
    <path d="M4 2.5h5l3 3v8H4z" />
    <path d="M9 2.5v3h3" />
  </svg>
);

export const ChevronIcon = ({ className }: IconProps) => (
  <svg {...box} className={className}>
    <path d="m6 4 4 4-4 4" />
  </svg>
);

/** ピン止め（ADR-020）。押しピンの輪郭。 */
export const PinIcon = ({ className }: IconProps) => (
  <svg {...box} className={className}>
    <path d="M5.5 2.5h5" />
    <path d="M6.5 2.5v3.5l-2 2.5h7l-2-2.5V2.5" />
    <path d="M8 8.5v5" />
  </svg>
);
