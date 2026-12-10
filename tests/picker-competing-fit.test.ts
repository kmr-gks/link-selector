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
  vi.resetModules();
});

it("reconciles list scroll when the already requested expansion is completed by the status fit", async () => {
  document.body.innerHTML = '<main id="app"></main>';
  let height = 100;
  let notify!: () => void;
  let deferred!: () => void;
  let listFits = 0;
  let statusFits = 0;
  const choice = { id: "kept", name: "Chosen browser" };
  const initial = { id: 2, url: "https://example.com/", waiting: 0, browsers: [choice] };
  const updated = { ...initial, browsers: [{ id: "new", name: "New" }, choice] };
  let snapshot = initial;
  const observers = new Set<() => void>();

  vi.stubGlobal("ResizeObserver", class {
    constructor(private onResize: () => void) {}
    observe() { observers.add(this.onResize); }
    disconnect() { observers.delete(this.onResize); }
  });

  vi.mocked(listenPickerEvent).mockImplementation(async (event, callback) => {
    if (event === "picker-deferred") {
      deferred = () => callback({ id: 1, event, payload: [2, 1] as never });
    } else {
      notify = () => callback({ id: 1, event, payload: null as never });
    }
  });
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "picker_state") return snapshot as never;
    if (command === "fit_picker") {
      const fit = args as { growOnly?: boolean; growIfPresented?: boolean };
      if (fit.growIfPresented && ++listFits === 1) throw new Error("temporary layout IPC failure");
      if (fit.growOnly) {
        statusFits++;
        height = 140;
        observers.forEach(observer => observer());
        return { expandedViewportHeight: window.innerHeight } as never;
      }
      // The initial fit is already satisfied, and after growth the later request
      // measures exactly the current size, so it changes no native geometry.
      return false as never;
    }
    return undefined as never;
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
    const displacement = list?.querySelector('[data-browser-id="new"]') ? 70 : 0;
    return new DOMRect(0, 10 + 150 + displacement - (list?.scrollTop ?? 0), 300, 30);
  });

  await import("../src/main");
  const list = () => document.querySelector(".browsers")!;
  const focused = () => document.querySelector<HTMLButtonElement>('[data-browser-id="kept"]')!;
  await vi.waitFor(() => expect(focused()).not.toBeNull());
  list().scrollTop = 120;
  focused().focus();

  snapshot = updated;
  notify();
  await vi.waitFor(() => expect(listFits).toBe(1));
  expect(document.activeElement).toBe(focused());
  expect(list().scrollTop).toBe(150);

  // A newly deferred link updates only the waiting banner, preserving focus.
  deferred();
  await vi.waitFor(() => expect(statusFits).toBe(1));
  notify();
  await vi.waitFor(() => expect(listFits).toBe(2));
  expect(document.activeElement).toBe(focused());
  expect(list().scrollTop).toBe(120);
});
