// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listenPickerEvent } from "../src/picker-events";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../src/picker-events", () => ({ listenPickerEvent: vi.fn() }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: "picker-2" }) }));

it("retries a failed fit after recovering from missed reopen notification", async () => {
  document.body.innerHTML = '<main id="app"></main>';
  let sendChange: (() => void) | undefined;
  let installListener!: () => void;
  const waitToRegister = new Promise<void>((resolve) => { installListener = resolve; });
  let fits = 0;
  vi.mocked(listenPickerEvent)
    .mockRejectedValueOnce(new Error("temporary registration failure"))
    .mockRejectedValueOnce(new Error("temporary registration failure"))
    .mockImplementation(async (event, callback) => {
      await waitToRegister;
      sendChange = () => callback({ id: 1, event, payload: null as never });
    });
  vi.mocked(invoke).mockImplementation(async (command) => {
    if (command === "picker_state") {
      return { id: 2, url: "https://example.com/", waiting: 0, browsers: [] } as never;
    }
    if (command === "fit_picker" && ++fits === 1) throw new Error("temporary fit failure");
    return undefined as never;
  });
  await import("../src/main");
  await vi.waitFor(() => expect(fits).toBe(1));
  window.dispatchEvent(new Event("focus"));
  sendChange?.();
  expect(sendChange).toBeUndefined();

  await vi.waitFor(() => expect(listenPickerEvent).toHaveBeenCalledTimes(3));
  installListener();
  await vi.waitFor(() => expect(sendChange).toBeDefined());
  await vi.waitFor(() => expect(fits).toBe(2), { timeout: 650 });
});
