// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../src/picker-events", () => ({ listenPickerEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: "main" }) }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.resetModules();
});

it.each(["same choice", "other control", "number shortcut", "shortcut from copy", "manual scroll", "automatic clamp"])("handles a failed launch after %s", async (scenario) => {
  document.body.innerHTML = '<main id="app"></main>';
  let failLaunch!: (error: Error) => void;
  vi.mocked(invoke).mockImplementation(async (command) => {
    if (command === "picker_state") return {
      id: 1, url: "https://example.com/", waiting: 0,
      browsers: [{ id: "browser", name: "Browser" }, { id: "second", name: "Second browser" }],
    } as never;
    if (command === "open_browser") return new Promise((_, reject) => { failLaunch = reject; });
    return {} as never;
  });

  const listeners = vi.spyOn(window, "addEventListener");
  await import("../src/main");
  const keydown = listeners.mock.calls.find(([event]) => event === "keydown")?.[1] as EventListener;
  listeners.mockRestore();
  const choice = () => document.querySelector<HTMLButtonElement>(".browser")!;
  const second = () => document.querySelector<HTMLButtonElement>('[data-browser-id="second"]')!;
  await vi.waitFor(() => expect(choice()).not.toBeNull());
  const copy = document.querySelector<HTMLButtonElement>(".copy-link")!;
  const list = document.querySelector<HTMLUListElement>(".browsers")!;
  let listHeight = 100;
  vi.spyOn(list, "scrollHeight", "get").mockReturnValue(400);
  vi.spyOn(list, "clientHeight", "get").mockImplementation(() => listHeight);
  if (scenario === "automatic clamp") list.scrollTop = 236;
  const fromCopy = scenario === "shortcut from copy";
  const numberShortcut = scenario === "number shortcut" || fromCopy;
  (fromCopy ? copy : choice()).focus();
  if (numberShortcut) keydown(new KeyboardEvent("keydown", { key: "2" }));
  else choice().click();
  await vi.waitFor(() => expect(choice().disabled).toBe(true));
  // A WebView blurs a focused button when it is disabled.
  if (scenario === "other control") copy.focus();
  else if (!fromCopy) {
    document.body.tabIndex = -1;
    document.body.focus();
    document.body.removeAttribute("tabindex");
  }
  if (scenario === "manual scroll") list.scrollTop = 350;
  if (scenario === "automatic clamp") {
    listHeight = 400;
    list.scrollTop = 0;
    list.dispatchEvent(new Event("scroll"));
  }
  failLaunch(new Error("temporary browser launch failure"));

  await vi.waitFor(() => expect(choice().disabled).toBe(false));
  if (scenario === "other control") expect(document.activeElement).toBe(copy);
  else if (scenario === "manual scroll") {
    expect(document.activeElement).toBe(document.body);
    expect(list.scrollTop).toBe(350);
  } else {
    const expected = numberShortcut ? second() : choice();
    expect(document.activeElement).toBe(expected);
    expected.click();
    const launches = vi.mocked(invoke).mock.calls.filter(([command]) => command === "open_browser");
    expect(launches).toEqual([
      ["open_browser", { id: 1, browserId: expected.dataset.browserId }],
      ["open_browser", { id: 1, browserId: expected.dataset.browserId }],
    ]);
    failLaunch(new Error("second launch failure"));
    await vi.waitFor(() => expect(choice().disabled).toBe(false));
  }
});
