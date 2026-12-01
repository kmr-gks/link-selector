// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listenPickerEvent } from "../src/picker-events";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../src/picker-events", () => ({ listenPickerEvent: vi.fn() }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: "picker-2" }) }));

it("does not retry a superseded fit against a detached browser list", async () => {
  document.body.innerHTML = '<main id="app"></main>';
  let reopen!: () => void;
  let finishRegistration!: () => void;
  let rejectFirstFit!: (cause: Error) => void;
  let changeList = false;
  const fits: unknown[] = [];

  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
    if (this.id === "app") return 465;
    if (this.isConnected && this.matches("ul.browsers")) return changeList ? 700 : 300;
    return 0;
  });
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.isConnected && this.matches("ul.browsers") ? 300 : 0;
  });
  vi.mocked(listenPickerEvent).mockImplementation(async (event, callback) => {
    await new Promise<void>((resolve) => { finishRegistration = resolve; });
    reopen = () => callback({ id: 1, event, payload: null as never });
  });
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "picker_state") {
      return {
        id: 2, url: "https://example.com/", waiting: 0,
        browsers: changeList
          ? Array.from({ length: 12 }, (_, index) => ({ id: String(index), name: "Browser " + index }))
          : [{ id: "old", name: "Old browser" }],
      } as never;
    }
    if (command === "fit_picker") {
      fits.push(args);
      if (fits.length === 1) {
        return new Promise<never>((_, reject) => { rejectFirstFit = reject; });
      }
      if (fits.length === 2) throw new Error("temporary IPC failure before native fit");
    }
    return undefined as never;
  });

  await import("../src/main");
  await vi.waitFor(() => expect(fits).toHaveLength(1));
  finishRegistration();
  await vi.waitFor(() => expect(reopen).toBeDefined());

  changeList = true;
  reopen();
  await vi.waitFor(() => expect(fits).toHaveLength(2));
  expect(fits[1]).toMatchObject({ contentHeight: 865 });
  rejectFirstFit(new Error("earlier fit failed"));
  await new Promise((resolve) => setTimeout(resolve, 50));

  // Only the active list may request another fit; an old callback's measurements are stale.
  expect(fits.map((args) => (args as { contentHeight: number }).contentHeight)).toEqual([465, 865]);
});
