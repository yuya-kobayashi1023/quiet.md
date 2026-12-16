// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import * as native from "@/services/native-bridge";
import { PALETTES, SettingsService } from "./index";

vi.mock("@/services/native-bridge", () => ({
  loadAppSettings: vi.fn(),
  saveAppSettings: vi.fn(async () => {}),
}));

afterEach(() => {
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.palette;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("外観の設定（AC-H）", () => {
  it("既存のダーク設定を保ち、配色がない場合は Mist で開く", async () => {
    vi.mocked(native.loadAppSettings).mockResolvedValueOnce({ theme: "dark" });
    const service = new SettingsService();
    await service.load();
    expect(document.documentElement.dataset).toMatchObject({ theme: "dark", palette: "mist" });
  });

  it("未知の値は既定値に戻し、他の設定は保持する", async () => {
    vi.mocked(native.loadAppSettings).mockResolvedValueOnce({
      theme: null,
      palette: "missing",
      fontSize: 16,
    });
    const service = new SettingsService();
    await service.load();
    expect(service.get()).toMatchObject({ theme: "system", palette: "mist", fontSize: 16 });
  });

  it.each(PALETTES)("配色 $name は明暗を変えても保持され、次回起動時にも復元される", async ({ id }) => {
    const service = new SettingsService();
    service.update({ theme: "light" });
    service.update({ palette: id });
    expect(document.documentElement.dataset).toMatchObject({ theme: "light", palette: id });
    service.update({ theme: "dark" });
    expect(document.documentElement.dataset).toMatchObject({ theme: "dark", palette: id });
    await service.flush();
    const saved = vi.mocked(native.saveAppSettings).mock.calls[0]![0];
    expect(saved).toMatchObject({ theme: "dark", palette: id });
    vi.mocked(native.loadAppSettings).mockResolvedValueOnce(saved);
    const restored = new SettingsService();
    await restored.load();
    expect(restored.get()).toMatchObject({ theme: "dark", palette: id });
  });

  it("システム連動時だけ OS の明暗に追従し、選んだ配色を維持する", async () => {
    const media = Object.assign(new EventTarget(), { matches: false });
    vi.stubGlobal("matchMedia", () => media);
    vi.mocked(native.loadAppSettings).mockResolvedValueOnce({ palette: "iris" });
    const service = new SettingsService();
    await service.load();
    const root = document.documentElement;
    expect(root.dataset).toMatchObject({ theme: "light", palette: "iris" });
    media.matches = true;
    media.dispatchEvent(new Event("change"));
    expect(root.dataset).toMatchObject({ theme: "dark", palette: "iris" });
    service.update({ theme: "dark" });
    media.matches = false;
    media.dispatchEvent(new Event("change"));
    expect(root.dataset).toMatchObject({ theme: "dark", palette: "iris" });
    await service.flush();
  });

  it("AC-H-11 AC-O-3: Theme・配色・設定が保存後の再起動で復元される", async () => {
    const first = new SettingsService();
    first.update({
      theme: "dark",
      palette: "olive",
      fontSize: 16,
      lastWorkspace: "/notes",
      openLastNoteOnLaunch: true,
    });
    await first.flush();

    const saved = vi.mocked(native.saveAppSettings).mock.calls.at(-1)?.[0];
    expect(saved).toMatchObject({
      theme: "dark",
      palette: "olive",
      fontSize: 16,
      lastWorkspace: "/notes",
      openLastNoteOnLaunch: true,
    });

    delete document.documentElement.dataset.theme;
    delete document.documentElement.dataset.palette;

    vi.mocked(native.loadAppSettings).mockResolvedValueOnce(saved);
    const restarted = new SettingsService();
    await restarted.load();

    expect(restarted.get()).toMatchObject({
      theme: "dark",
      palette: "olive",
      fontSize: 16,
      lastWorkspace: "/notes",
      openLastNoteOnLaunch: true,
    });
    expect(document.documentElement.dataset).toMatchObject({ theme: "dark", palette: "olive" });
  });
});

describe("フォーカス・タイプライター・集中表示（ADR-034 / AC-Q-1 / AC-Q-13）", () => {
  it("3 つとも既定は off で、切り替えた値は次回起動時にも復元される", async () => {
    vi.mocked(native.loadAppSettings).mockResolvedValueOnce({ theme: "light" });
    const service = new SettingsService();
    await service.load();
    expect(service.get()).toMatchObject({ focusMode: false, typewriterMode: false, zenMode: false });

    service.update({ focusMode: true, typewriterMode: true, zenMode: true });
    await service.flush();
    const saved = vi.mocked(native.saveAppSettings).mock.calls.at(-1)![0];
    expect(saved).toMatchObject({ focusMode: true, typewriterMode: true, zenMode: true });

    vi.mocked(native.loadAppSettings).mockResolvedValueOnce(saved);
    const restored = new SettingsService();
    await restored.load();
    expect(restored.get()).toMatchObject({ focusMode: true, typewriterMode: true, zenMode: true });
  });
});
