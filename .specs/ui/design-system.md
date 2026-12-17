# Design System

> 現PrototypeのTokenをProduction向けに整理したDraft。  
> DarkはLightの反転ではなく別スキーマ。

## 1. Color roles

### カラーテーマ（ADR-032）

Mist（青緑）、Ocean（青）、Iris（紫）、Sakura（桜色）、Amber（琥珀色）、Clay（赤土色）、Olive（黄緑）、Graphite（グレー）に各2組の色を定義する。
背景・文字・レール・モード・アクセント・選択範囲の具体値は `src/ui/tokens/palettes.css` に集約する。
設定の見本にも同じトークンを使う。コードの5色、成功・エラー、選択文字、競合時の差分の4色（ADR-038、AUTO-131）は明暗ごとに全配色で共有する。

### Mist（ADR-030）

Light / Dark とも、小さな文字の色は背景に対して 4.5:1 以上を保つ（U-019）。
作業面が `--desk`、本文が `--canvas`。レールと選択中の表示モードにはそれぞれ専用の文字色を使う。

| Role | Light sidebar | Light canvas | Dark sidebar | Dark canvas |
|---|---:|---:|---:|---:|
| `--text-subtle` | 5.10 | 5.50 | 7.14 | 6.83 |
| `--text-muted` | 5.44 | 5.87 | 8.31 | 7.94 |
| `--text-secondary` | 6.47 | 6.98 | 10.39 | 9.93 |
| `--accent-text` | 6.10 | 6.58 | 10.44 | 9.98 |
| `--syntax-marker` | 5.29 | 5.72 | 9.94 | 9.50 |

| Role | Light | Dark |
|---|---|---|
| `--canvas` | #fdfefb | #1b2425 |
| `--desk` | #e9efec | #131b1d |
| `--rail` | #1e3935 | #122c29 |
| `--rail-ink` | #d2e6df | #cae6dc |
| `--rail-mark` | #7dd4b8 | #7dd4b8 |
| `--mode` | #234e45 | #b4e2d4 |
| `--mode-ink` | #f5fcf9 | #163932 |
| `--editing` | #eaf4ee | #233834 |
| `--sidebar` | #f1f6f3 | #182021 |
| `--selected` | #dcece6 | #29433e |
| `--border` | #d2dfd9 | #344645 |
| `--text-primary` | #183e38 | #e5f3ee |
| `--text-editor` | #304642 | #d3e3df |
| `--text-prose` | #304642 | #d3e3df |
| `--text-secondary` | #425e57 | #bed1ca |
| `--text-muted` | #506961 | #abbbb8 |
| `--text-subtle` | #566d65 | #9caeaa |
| `--accent` | #247e70 | #83d8c6 |
| `--accent-text` | #136859 | #94dbc9 |
| `--syntax-marker` | #1b7262 | #90d6c3 |
| `--success` | #34785c | #73b794 |
| `--error` | #b44332 | #f18b79 |
| `--code-keyword` | #8a3a6b | #da94c1 |
| `--code-string` | #3d6b45 | #8fbf8a |
| `--code-number` | #8c5014 | #e0a468 |
| `--code-comment` | #66645d | #aaa7a2 |
| `--code-entity` | #2f5d8c | #82b0dc |
| `--selection` | #abded2 | #385f67 |
| `--selection-text` | #16150f | #ebe8df |
| `--diff-mine-bg` | #f0f5f9 | #1d2834 |
| `--diff-mine-mark` | #e0e9f2 | #2a3a4c |
| `--diff-theirs-bg` | #faf3e8 | #2e271d |
| `--diff-theirs-mark` | #f3e7d4 | #433626 |

---

## 2. Semantic rules

### Accent

Accentは以下に限定する。

- Link
- Dirty dot
- Markdown syntax punctuation
- 短いemphasis

[DECIDED: U-019]

文字に使う場合は `--accent-text` を使う。
`--accent` はdirty dotのような非文字要素に限る。
小さい文字には背景と十分なコントラストを確保できる専用色を使う。

禁止:

- Primary large button全面
- Sidebar全面
- Selected file全面
- Large card background

### Success

文書の保存成功を常時Greenで表示しない。

Settings変更等、一時FBに限定可能。

### Error

[DRAFT]

Error colorはProductionで別Semantic tokenを追加する。

推奨Light:

```css
--error: #b44332;
```

推奨Dark:

```css
--error: #e07a68;
```

保存失敗はError icon + textで表示し、色だけに依存しない。

---

## 3. Typography

### UI

```text
Segoe UI Variable Text / Noto Sans JP / Inter
system-ui fallback
```

用途:

- Buttons
- Settings
- Navigation
- Title

### Mono

```text
ui-monospace
SFMono-Regular
Menlo
Monaco
Consolas
Liberation Mono
BIZ UDGothic     ← 日本語（Windows 同梱の等幅）
MS Gothic
Osaka-Mono
```

日本語の顔を**必ず末尾に持つ**。font-familyは1文字ずつ前から解決するため、
CJKを持たないConsolas等では日本語だけがWebViewの既定フォントへ落ち、
ASCIIと字幅が揃わなくなる（表の桁が崩れる）。

ただしASCIIとCJKの字幅比は1:2にはならない。実測（Chromium / 14px）でCJKは1em、
ASCIIは約0.55emなので1:1.82。日本語が等幅になるところまでを目的とし、
Latinの見た目を犠牲にしてまで比を揃えることはしない。

用途:

- Markdown source
- Metadata keys
- Breadcrumb
- Status bar
- Shortcut
- Tooltip

### Preview prose

Default:

```text
Iowan Old Style
Palatino
Georgia
```

SettingsでSans serif選択可能。

---

## 4. Font sizes

Draft scale:

| Role | Size |
|---|---:|
| Micro status | 11.5px |
| Sidebar file | 13px |
| UI | 11.5–13px |
| Editor source | 14px |
| Live | Editor source + 4px |
| Preview prose | 18px |
| H2 Preview | 23px |
| Document title | 36px |

---

## 5. Radius

基本は7px。紙面は16px。

- Button: 7px
- Row hover: 7px
- Input: 4px
- Tooltip: 4px
- Modal: 8pxまで許容

Pillの乱用は禁止。

---

## 6. Borders

1px Hairlineを基本。

面差を作れる場合はBorderを増やさない。

Settings行のように、Hover backgroundだけで十分な場所へDividerを追加しない。

---

## 7. Shadow

ShadowはFlyout系だけ。

- Tooltip
- TOC Popover
- Command Palette
- Settings Modal

通常のSidebar row / Editor areaにはDrop shadowを使わない。

---

## 8. Motion

推奨:

| Interaction | Duration |
|---|---:|
| Hover | 100–120ms |
| Active state | 120–150ms |
| Dirty dot | 120ms |
| Modal / Popover | 150–180ms |
| Sidebar collapse | 180ms |

Easing:

```css
cubic-bezier(.2, .8, .2, 1)
```

またはOSに違和感のないease-out。

---

## 9. Motion principle

「動いていること」ではなく「状態が変わったこと」が分かればよい。

避ける:

- Large scale animation
- Bounce
- Glow
- Continuous animation
- Cursor follow
- Page-wide fade

`prefers-reduced-motion` を尊重。

---

## 10. Icons

- 14–16px
- Thin monoline
- 原則currentColor
- Decorative filled iconを増やさない

SettingsはGearではなくSlider controls系を採用。

---

## 11. Hover

Sidebar utility / file row:

- 背景を一段だけ濃く
- textをprimaryへ近づける
- 位置を動かさない

---

## 12. Focus

[DECIDED: U-019]

Focus ringはcanvasに対して3:1以上のコントラストを確保する。

Keyboard focusはHoverより明確にする。

推奨:

```css
outline: 1px solid color-mix(...);
outline-offset: 1px;
```

Focus ringを完全に消さない。
