// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listenPickerEvent } from "../src/picker-events";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../src/picker-events", () => ({ listenPickerEvent: vi.fn() }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: "picker-2" }) }));

it("asks the native window to grow when the same link gets more browser choices", async () => {
  document.body.innerHTML = '<main id="app"></main>';
  const first = { id: 2, url: "https://example.com/", waiting: 0, browsers: [{ id: "first", name: "First" }] };
  const updated = {
    ...first,
    browsers: [...first.browsers, ...Array.from({ length: 7 }, (_, i) => ({ id: String(i), name: String(i) }))],
  };
  let next = first;
  const fits: unknown[] = [];
  let sendChange!: () => void;
  vi.mocked(listenPickerEvent).mockImplementation(async (event, callback) => {
    sendChange = () => callback({ id: 1, event, payload: null as never });
  });
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "picker_state") return next as never;
    if (command === "fit_picker") fits.push(args);
    return undefined as never;
  });
  await import("../src/main");
  await vi.waitFor(() => expect(fits).toHaveLength(1));
  expect(fits[0]).not.toHaveProperty("growIfPresented");
  next = updated;
  sendChange();
  await vi.waitFor(() => expect(fits).toHaveLength(2));
  expect(fits[1]).toMatchObject({ id: 2, growIfPresented: true });

  next = first;
  sendChange();
  await vi.waitFor(() => expect(fits).toHaveLength(3));
  expect(fits[2]).not.toHaveProperty("growIfPresented");
});
