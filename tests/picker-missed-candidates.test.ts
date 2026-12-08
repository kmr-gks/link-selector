// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listenPickerEvent } from "../src/picker-events";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../src/picker-events", () => ({ listenPickerEvent: vi.fn() }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: "picker-2" }) }));

it("reconciles browser candidates after a reopen during notification registration", async () => {
  document.body.innerHTML = '<main id="app"></main>';
  const existing = { id: "a", name: "Browser A" };
  const added = { id: "b", name: "Browser B" };
  let browsers = [existing];
  let register!: () => void;
  let notify: (() => void) | undefined;
  const registering = new Promise<void>(resolve => { register = resolve; });
  vi.mocked(listenPickerEvent)
    .mockRejectedValueOnce(new Error("temporary registration failure"))
    .mockRejectedValueOnce(new Error("temporary registration failure"))
    .mockImplementation(async (event, callback) => {
      await registering;
      notify = () => callback({ id: 1, event, payload: null as never });
    });
  vi.mocked(invoke).mockImplementation(async command => {
    if (command === "picker_state") {
      return { id: 2, url: "https://example.com/", waiting: 0, browsers } as never;
    }
    if (command === "picker_icons") return {} as never;
    return false as never;
  });
  await import("../src/main");
  await vi.waitFor(() => expect(document.querySelector("button.browser")?.textContent).toContain("Browser A"));
  await vi.waitFor(() => expect(listenPickerEvent).toHaveBeenCalledTimes(3));
  browsers = [existing, added];
  // Reopening emits picker-changed before registration finishes.
  window.dispatchEvent(new Event("focus"));
  notify?.();
  expect(notify).toBeUndefined();
  register();
  await vi.waitFor(() => expect(notify).toBeDefined());
  await vi.waitFor(() => expect(document.querySelectorAll("button.browser")).toHaveLength(2), { timeout: 600 });
  expect(document.querySelector("[data-browser-id=b]")?.textContent).toContain("Browser B");
});
