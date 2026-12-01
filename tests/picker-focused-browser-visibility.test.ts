// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listenPickerEvent } from "../src/picker-events";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../src/picker-events", () => ({ listenPickerEvent: vi.fn() }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: "picker-2" }) }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
});

it.each([
  { shift: 70, scrollTop: 150 },
  { shift: -80, scrollTop: 70 },
  { shift: 20, scrollTop: 120 },
])("keeps the focused browser visible after its row moves by $shift", async ({ shift, scrollTop }) => {
  document.body.innerHTML = '<main id="app"></main>';
  const choice = { id: "kept", name: "Chosen browser" };
  const others = [{ id: "a", name: "Browser A" }, { id: "b", name: "Browser B" }];
  const initial = { id: 2, url: "https://example.com/" + "a".repeat(3000), waiting: 0, browsers: [others[0], choice] };
  const updated = { ...initial, browsers: [others[1], choice, others[0]] };
  let state = initial;
  let refresh!: () => void;
  vi.mocked(listenPickerEvent).mockImplementation(async (event, callback) => {
    refresh = () => callback({ id: 1, event, payload: null as never });
  });
  vi.mocked(invoke).mockImplementation(async (command) => {
    if (command === "picker_state") return state as never;
    if (command === "picker_icons") return {} as never;
    return undefined as never;
  });
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.matches(".browsers") ? 100 : 0;
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.matches(".browsers")) return new DOMRect(0, 10, 300, 100);
    const list = this.closest(".browsers");
    const displacement = state === updated ? shift : 0;
    return new DOMRect(0, 10 + 150 + displacement - (list?.scrollTop ?? 0), 300, 30);
  });

  await import("../src/main");
  const focusedBrowser = () => document.querySelector<HTMLButtonElement>('[data-browser-id="kept"]')!;
  await vi.waitFor(() => expect(focusedBrowser()).not.toBeNull());
  document.querySelector(".browsers")!.scrollTop = 120;
  document.querySelector(".link-url")!.scrollTop = 51;
  focusedBrowser().focus();

  state = updated;
  refresh();
  await vi.waitFor(() => expect(document.querySelector('[data-browser-id="b"]')).not.toBeNull());
  expect(document.activeElement).toBe(focusedBrowser());
  expect(document.querySelector(".browsers")!.scrollTop).toBe(scrollTop);
  expect(document.querySelector(".link-url")!.scrollTop).toBe(51);
});
