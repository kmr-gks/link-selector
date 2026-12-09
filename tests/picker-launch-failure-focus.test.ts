// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../src/picker-events", () => ({ listenPickerEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: "main" }) }));

afterEach(() => {
  vi.resetModules();
});

it.each([false, true])("restores the failed launch focus unless focus moved to another control (%s)", async (movedFocus) => {
  document.body.innerHTML = '<main id="app"></main>';
  let failLaunch!: (error: Error) => void;
  vi.mocked(invoke).mockImplementation(async (command) => {
    if (command === "picker_state") return {
      id: 1, url: "https://example.com/", waiting: 0,
      browsers: [{ id: "browser", name: "Browser" }],
    } as never;
    if (command === "open_browser") return new Promise((_, reject) => { failLaunch = reject; });
    return {} as never;
  });

  await import("../src/main");
  const choice = () => document.querySelector<HTMLButtonElement>(".browser")!;
  await vi.waitFor(() => expect(choice()).not.toBeNull());
  const copy = document.querySelector<HTMLButtonElement>(".copy-link")!;
  choice().focus();
  choice().click();
  await vi.waitFor(() => expect(choice().disabled).toBe(true));
  // A WebView blurs a focused button when it is disabled.
  if (movedFocus) copy.focus();
  else {
    document.body.tabIndex = -1;
    document.body.focus();
    document.body.removeAttribute("tabindex");
  }
  expect(document.activeElement).toBe(movedFocus ? copy : document.body);
  failLaunch(new Error("temporary browser launch failure"));

  await vi.waitFor(() => expect(choice().disabled).toBe(false));
  expect(document.activeElement).toBe(movedFocus ? copy : choice());
  if (!movedFocus) {
    choice().click();
    expect(vi.mocked(invoke).mock.calls.filter(([command]) => command === "open_browser")).toHaveLength(2);
    failLaunch(new Error("second launch failure"));
    await vi.waitFor(() => expect(choice().disabled).toBe(false));
  }
});
