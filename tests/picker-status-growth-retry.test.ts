// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listenPickerEvent } from "../src/picker-events";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../src/picker-events", () => ({ listenPickerEvent: vi.fn() }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: "main", isVisible: async () => true }) }));

it("retries a failed status grow when the same picker is reopened with a renamed browser", async () => {
  document.body.innerHTML = '<main id="app"></main>';
  let view = { id: 1, url: "https://example.com/", waiting: 0, browsers: [{ id: "safari", name: "Safari" }] };
  let changed!: () => void;
  let stateReads = 0;
  let grows = 0;
  let fits = 0;
  let presented = false;

  vi.mocked(listenPickerEvent).mockImplementation(async (event, callback) => {
    if (event === "picker-changed") changed = () => callback({ id: 1, event, payload: null as never });
  });
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "picker_state") {
      stateReads++;
      return { ...view } as never;
    }
    if (command === "fit_picker") {
      const fit = args as { growOnly?: boolean; growIfPresented?: boolean };
      if (fit.growOnly || fit.growIfPresented) {
        if (++grows === 1) throw new Error("transient IPC failure");
        return true as never;
      }
      fits++;
      // Rust can_fit() disallows an ordinary fit once Presented.
      if (presented) return false as never;
      presented = true;
      return true as never;
    }
    if (command === "picker_icons") return {} as never;
    return undefined as never;
  });

  await import("../src/main");
  const copy = () => document.querySelector<HTMLButtonElement>(".copy-link")!;
  await vi.waitFor(() => expect(fits).toBe(1));
  copy().click();
  await vi.waitFor(() => expect(grows).toBe(1));

  view = { ...view, browsers: [{ id: "safari", name: "Safari New" }] };
  changed();
  await vi.waitFor(() => expect(fits).toBe(2));
  expect(document.querySelector(".browser-name")?.textContent).toBe("Safari New");
  expect(document.querySelector(".status")?.textContent).toBe("リンクをコピーしました。");

  changed();
  await vi.waitFor(() => expect(stateReads).toBe(3));
  expect(grows).toBe(2);
});
