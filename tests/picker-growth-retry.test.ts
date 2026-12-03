// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listenPickerEvent } from "../src/picker-events";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../src/picker-events", () => ({ listenPickerEvent: vi.fn() }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: "picker-2" }) }));

it("retries growth using the latest list when the earlier automatic expansion failed", async () => {
  document.body.innerHTML = '<main id="app"></main>';
  const first = { id: 2, url: "https://example.com/", waiting: 0, browsers: [{ id: "a", name: "First" }] };
  const added = {
    ...first,
    browsers: [...first.browsers, ...Array.from({ length: 7 }, (_, i) => ({ id: String(i), name: String(i) }))],
  };
  const reordered = { ...added, browsers: [...added.browsers.slice(1), added.browsers[0]] };
  let next = first;
  let notify!: () => void;
  let reads = 0;
  const fits: { growOnly?: boolean; growIfPresented?: boolean }[] = [];
  let expanded = false;
  vi.mocked(listenPickerEvent).mockImplementation(async (event, callback) => {
    notify = () => callback({ id: 1, event, payload: null as never });
  });
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "picker_state") {
      reads++;
      return next as never;
    }
    if (command === "fit_picker") {
      const fit = args as (typeof fits)[number];
      fits.push(fit);
      if (fits.length === 2) throw new Error("temporary IPC failure before resizing");
      // On subsequent requests the native window is already Presented; ordinary initial fits are ignored.
      if (fit.growIfPresented || fit.growOnly) expanded = true;
    }
    return undefined as never;
  });
  await import("../src/main");
  await vi.waitFor(() => expect(fits).toHaveLength(1));
  next = added;
  notify();
  await vi.waitFor(() => expect(fits).toHaveLength(2));
  expect(fits[1]).toHaveProperty("growIfPresented", true);

  next = reordered;
  notify();
  await vi.waitFor(() => expect(document.querySelector(".browser-name")?.textContent).toBe("0"));

  notify();
  await vi.waitFor(() => expect(reads).toBe(4));
  expect(expanded).toBe(true);
});
