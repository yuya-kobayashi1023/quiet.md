// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Metadata } from "./Metadata";

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  host.remove();
  vi.unstubAllGlobals();
});

it("ADR-036 §2.2(B): YAML を解析できないときの .metadata-error は Fields / Raw の両方で role=alert で伝える", async () => {
  await act(async () => {
    root.render(<Metadata raw={"title: [閉じていない"} onChangeRaw={() => {}} />);
  });
  await act(async () => {
    host.querySelector<HTMLButtonElement>(".metadata-summary")!.click();
  });

  const fieldsError = host.querySelector<HTMLElement>(".metadata-error");
  expect(fieldsError?.textContent).toContain("YAML を解析できない");
  expect(fieldsError?.getAttribute("role")).toBe("alert");

  const rawTab = [...host.querySelectorAll("button")].find((b) => b.textContent === "Raw")!;
  await act(async () => {
    rawTab.click();
  });
  const rawError = host.querySelector<HTMLElement>(".metadata-error");
  expect(rawError).not.toBeNull();
  expect(rawError?.getAttribute("role")).toBe("alert");
});
