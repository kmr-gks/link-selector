// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listenPickerEvent } from "../src/picker-events";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../src/picker-events", () => ({ listenPickerEvent: vi.fn() }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: "picker-2" }) }));

it("fits the enlarged choice list when a maximized picker returns to its normal size", async () => {
  document.body.innerHTML = '<main id="app"></main>';
  const initial = { id: 2, url: "https://example.com/", waiting: 0, browsers: [{ id: "a", name: "A" }] };
  const updated = { ...initial, browsers: [...initial.browsers, ...Array.from({ length: 7 }, (_, i) => ({ id: String(i), name: String(i) }))] };
  let state = initial;
  let maximized = false;
  let fits = 0;
  let fitsWhileNormal = 0;
  let changed!: () => void;
  vi.mocked(listenPickerEvent).mockImplementation(async (event, callback) => {
    changed = () => callback({ id: 1, event, payload: null as never });
  });
  vi.mocked(invoke).mockImplementation(async (command) => {
    if (command === "picker_state") return state as never;
    if (command === "fit_picker") {
      fits++;
      if (maximized) throw new Error("Picker layout can be adjusted after restoring the window");
      fitsWhileNormal++;
    }
    return undefined as never;
  });

  await import("../src/main");
  await vi.waitFor(() => expect(fits).toBe(1));
  maximized = true;
  state = updated;
  changed();
  await vi.waitFor(() => expect(fits).toBe(2));
  maximized = false;
  // The native restore handler emits the picker change for deferred growth.
  changed();
  await vi.waitFor(() => expect(fitsWhileNormal).toBe(2), { timeout: 450 });
});
