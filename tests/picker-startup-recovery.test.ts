// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listenPickerEvent } from "../src/picker-events";
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../src/picker-events", () => ({ listenPickerEvent: vi.fn() }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: "main", isVisible: async () => true }) }));

it("recovers the first visible link after two short-lived IPC failures", async () => {
  document.body.innerHTML = '<main id="app"></main>';
  vi.mocked(listenPickerEvent).mockResolvedValue(undefined);
  let reads = 0;
  vi.mocked(invoke).mockImplementation(async command => {
    if (command !== "picker_state") return {} as never;
    if (++reads <= 2) throw new Error("picker_state temporarily unavailable");
    return { id: 1, url: "https://example.com/", waiting: 0,
      browsers: [{ id: "a", name: "Browser A" }] } as never;
  });
  await import("../src/main");
  await vi.waitFor(() => expect(document.querySelector(".close-load-error")).not.toBeNull());
  expect(reads).toBe(2);
  await vi.waitFor(() => expect(document.querySelector(".browser-name")?.textContent).toBe("Browser A"));
  expect(reads).toBe(3);
  expect(document.querySelector(".close-load-error")).toBeNull();
});
