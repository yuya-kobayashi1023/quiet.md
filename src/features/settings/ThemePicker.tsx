import { PALETTES, type AppSettings } from "@/services/settings-service";
import { CheckIcon } from "@/ui/components/deferred-icons";

const MODES = [
  { id: "system", name: "システム", path: "M1.5 2.5h13v9h-13zM8 11.5v2.5m-3 0h6" },
  {
    id: "light",
    name: "ライト",
    path: "M11 8a3 3 0 1 1-6 0 3 3 0 1 1 6 0M8 1v1.6M8 13.4V15M1 8h1.6M13.4 8H15M3 3l1.2 1.2M11.8 11.8 13 13M3 13l1.2-1.2M11.8 4.2 13 3",
  },
  { id: "dark", name: "ダーク", path: "M14 9.8A6.2 6.2 0 0 1 6.2 2 6.2 6.2 0 1 0 14 9.8Z" },
] as const;

function PalettePreview() {
  return (
    <svg className="palette-preview" viewBox="0 0 136 64" aria-hidden="true" preserveAspectRatio="none">
      <rect width="136" height="64" fill="var(--desk)" />
      <rect width="16" height="64" fill="var(--rail)" />
      <circle cx="8" cy="9" r="3" fill="var(--rail-mark)" />
      <path d="M6.5 22h3m-3 8h3m-3 8h3" stroke="var(--rail-ink)" strokeWidth="2" strokeLinecap="round" />
      <rect x="24" y="6" width="24" height="3" rx="1.5" fill="var(--text-secondary)" opacity=".65" />
      <rect x="110" y="4" width="18" height="7" rx="3.5" fill="var(--mode)" />
      <rect x="23" y="15" width="106" height="44" rx="4" fill="var(--canvas)" />
      <rect x="34" y="23" width="39" height="5" rx="2" fill="var(--text-primary)" />
      <path
        d="M35 35h80m-80 6h58"
        stroke="var(--text-muted)"
        strokeWidth="2"
        strokeLinecap="round"
        opacity=".58"
      />
      <rect x="33" y="46" width="86" height="8" rx="2" fill="var(--selected)" />
      <path d="M34 47v6m6-3h31" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

type Appearance = Pick<AppSettings, "theme" | "palette">;

export function ThemePicker({
  theme,
  palette,
  onChange,
}: Appearance & { onChange: (patch: Partial<Appearance>) => void }) {
  return (
    <>
      <div className="theme-mode">
        <span className="setting-label">表示モード</span>
        <div className="segmented" role="group" aria-label="表示モード">
          {MODES.map(({ id, name, path }) => (
            <button
              key={id}
              type="button"
              aria-pressed={theme === id}
              onClick={() => onChange({ theme: id })}
            >
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d={path} />
              </svg>
              {name}
            </button>
          ))}
        </div>
      </div>

      <fieldset className="palette-picker">
        <legend className="setting-label">カラーテーマ</legend>
        <div className="palette-grid">
          {PALETTES.map(({ id, name }) => (
            <label key={id} className="palette-card">
              <input
                type="radio"
                name="palette"
                value={id}
                checked={palette === id}
                onChange={() => onChange({ palette: id })}
              />
              <span data-palette={id}>
                <PalettePreview />
              </span>
              <span className="palette-caption">
                {name}
                {palette === id && <CheckIcon />}
              </span>
            </label>
          ))}
        </div>
      </fieldset>
    </>
  );
}
