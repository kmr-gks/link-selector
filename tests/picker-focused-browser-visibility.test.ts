// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listenPickerEvent } from "../src/picker-events";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../src/picker-events", () => ({ listenPickerEvent: vi.fn() }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: "picker-2" }) }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
});

it.each([
  { shift: 70, before: 120, after: 150 },
  { shift: -80, before: 120, after: 70 },
  { shift: 20, before: 120, after: 120 },
  { shift: 0, before: 220, after: 220 },
  { shift: 70, before: 120, after: 150, expanded: true, finalScroll: 120 },
  { shift: 70, before: 120, after: 150, expanded: true, manualScroll: 140, finalScroll: 140 },
  { shift: 70, before: 120, after: 150, expanded: true, clamped: true, finalScroll: 120 },
  { shift: 70, before: 120, after: 150, expanded: true, clamped: true, wheel: true, finalScroll: 130 },
  { shift: 70, before: 120, after: 150, expanded: true, redraw: true, finalScroll: 120 },
  { shift: 70, before: 120, after: 150, expanded: true, windowBlur: true, finalScroll: 120 },
  { shift: 70, before: 120, after: 150, expanded: false, finalScroll: 150 },
])("preserves list visibility with scroll $before and row movement $shift", async ({
  shift, before, after, expanded, manualScroll, finalScroll, clamped, wheel, redraw, windowBlur,
}) => {
  document.body.innerHTML = '<main id="app"></main>';
  const choice = { id: "kept", name: "Chosen browser" };
  const others = [{ id: "a", name: "Browser A" }, { id: "b", name: "Browser B" }];
  const initial = { id: 2, url: "https://example.com/" + "a".repeat(3000), waiting: 0, browsers: [others[0], choice] };
  const updated = { ...initial, browsers: [others[1], choice, others[0]] };
  let state = initial;
  let refresh!: () => void;
  let resize!: () => void;
  let height = 100;
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { resize = callback; }
    observe() {}
    disconnect() {}
  });
  vi.mocked(listenPickerEvent).mockImplementation(async (event, callback) => {
    refresh = () => callback({ id: 1, event, payload: null as never });
  });
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "picker_state") return state as never;
    if (command === "fit_picker") {
      return !!(expanded && (args as { growIfPresented?: boolean }).growIfPresented) as never;
    }
    if (command === "picker_icons") return {} as never;
    return undefined as never;
  });
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.matches(".browsers") ? height : 0;
  });
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.matches(".browsers") ? (clamped ? 270 : 500) : 0;
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.matches(".browsers")) return new DOMRect(0, 10, 300, 100);
    const list = this.closest(".browsers");
    const displacement = list?.querySelector('[data-browser-id="b"]') ? shift : 0;
    return new DOMRect(0, 10 + 150 + displacement - (list?.scrollTop ?? 0), 300, 30);
  });

  await import("../src/main");
  const focusedBrowser = () => document.querySelector<HTMLButtonElement>('[data-browser-id="kept"]')!;
  await vi.waitFor(() => expect(focusedBrowser()).not.toBeNull());
  document.querySelector(".browsers")!.scrollTop = before;
  document.querySelector(".link-url")!.scrollTop = 51;
  focusedBrowser().focus();

  state = updated;
  refresh();
  await vi.waitFor(() => expect(document.querySelector('[data-browser-id="b"]')).not.toBeNull());
  expect(document.activeElement).toBe(focusedBrowser());
  expect(document.querySelector(".browsers")!.scrollTop).toBe(after);
  expect(document.querySelector(".link-url")!.scrollTop).toBe(51);
  if (finalScroll !== undefined) {
    await vi.waitFor(() => expect(resize).toBeDefined());
    if (redraw) {
      const previousButton = focusedBrowser();
      state = { ...updated, browsers: [others[1], { ...choice, name: "Renamed browser" }, others[0]] };
      refresh();
      await vi.waitFor(() => expect(focusedBrowser()).not.toBe(previousButton));
      expect(document.activeElement).toBe(focusedBrowser());
      expect(document.querySelector(".browsers")!.scrollTop).toBe(after);
    }
    if (windowBlur) {
      focusedBrowser().dispatchEvent(new FocusEvent("blur", { relatedTarget: null }));
      expect(document.activeElement).toBe(focusedBrowser());
    }
    if (wheel) document.querySelector(".browsers")!.dispatchEvent(new WheelEvent("wheel", { deltaY: -20 }));
    if (manualScroll !== undefined) document.querySelector(".browsers")!.scrollTop = manualScroll;
    height = 140;
    if (clamped) {
      const list = document.querySelector(".browsers")!;
      list.scrollTop = list.scrollHeight - list.clientHeight;
      list.dispatchEvent(new Event("scroll"));
    }
    resize();
    expect(document.querySelector(".browsers")!.scrollTop).toBe(finalScroll);
    expect(document.activeElement).toBe(focusedBrowser());
    if (!expanded) {
      height = 100;
      resize();
      expect(document.querySelector(".browsers")!.scrollTop).toBe(after);
      expect(focusedBrowser().getBoundingClientRect().top).toBeLessThan(110);
    }
  }
});
