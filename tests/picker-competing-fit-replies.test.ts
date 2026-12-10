// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listenPickerEvent } from "../src/picker-events";
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../src/picker-events", () => ({ listenPickerEvent: vi.fn() }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: "main", isVisible: async () => true }) }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("keeps a larger pending automatic resize when a smaller confirmation arrives late", async () => {
  document.body.innerHTML = '<main id="app"></main>';
  const focusedBrowser = { id: "kept", name: "Browser" };
  const initial = { id: 1, url: "https://example.com/", browsers: [focusedBrowser], waiting: 0 };
  let view = initial;
  let changed!: () => void;
  let deferred!: () => void;
  let confirmListFit!: () => void;
  let confirmStatusFit!: () => void;
  let height = 100;
  vi.stubGlobal("innerHeight", 360);

  vi.mocked(listenPickerEvent).mockImplementation(async (event, callback) => {
    if (event === "picker-changed") changed = () => callback({ id: 1, event, payload: null as never });
    if (event === "picker-deferred") deferred = () => callback({ id: 1, event, payload: [1, 1] as never });
  });
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "picker_state") return { ...view } as never;
    if (command === "fit_picker") {
      const fit = args as { growOnly?: boolean; growIfPresented?: boolean };
      if (fit.growIfPresented) return new Promise((resolve) => {
        confirmListFit = () => resolve({ expandedViewportHeight: 380 } as never);
      });
      if (fit.growOnly) return new Promise((resolve) => {
        confirmStatusFit = () => resolve({ expandedViewportHeight: 420 } as never);
      });
    }
    return {} as never;
  });
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.matches(".browsers") ? height : 0;
  });
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.matches(".browsers") ? 500 : 0;
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.matches(".browsers")) return new DOMRect(0, 10, 300, height);
    const list = this.closest(".browsers");
    const displacement = list?.querySelector('[data-browser-id="new"]') ? 90 : 0;
    return new DOMRect(0, 10 + 150 + displacement - (list?.scrollTop ?? 0), 300, 30);
  });

  await import("../src/main");
  const list = () => document.querySelector(".browsers")!;
  const focused = () => document.querySelector<HTMLButtonElement>('[data-browser-id="kept"]')!;
  await vi.waitFor(() => expect(focused()).not.toBeNull());
  list().scrollTop = 120;
  focused().focus();
  view = { ...initial, browsers: [{ id: "new", name: "New" }, focusedBrowser] };
  changed();
  await vi.waitFor(() => expect(confirmListFit).toBeDefined());
  expect(list().scrollTop).toBe(170);
  deferred();
  await vi.waitFor(() => expect(confirmStatusFit).toBeDefined());

  // The native resize requests are applied in order, but IPC replies can complete independently.
  confirmStatusFit();
  await new Promise(resolve => setTimeout(resolve, 0));
  confirmListFit();
  await new Promise(resolve => setTimeout(resolve, 0));
  height = 120;
  vi.stubGlobal("innerHeight", 380);
  window.dispatchEvent(new Event("resize"));
  expect(list().scrollTop).toBe(170);
  height = 140;
  vi.stubGlobal("innerHeight", 420);
  window.dispatchEvent(new Event("resize"));
  expect(document.activeElement).toBe(focused());
  expect(list().scrollTop).toBe(120);
});
