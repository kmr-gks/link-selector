// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listenPickerEvent } from "../src/picker-events";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../src/picker-events", () => ({ listenPickerEvent: vi.fn() }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: "picker-2" }) }));

it("keeps the usable picker if the background refresh and a cancel concurrently fail", async () => {
  document.body.innerHTML = '<main id="app"></main>';
  const initial = { id: 2, url: "https://example.com/", waiting: 0, browsers: [{ id: "a", name: "Browser" }] };
  let sendChange!: () => void;
  let rejectCancel!: (reason: Error) => void;
  let stateReads = 0;
  let cancels = 0;
  vi.mocked(listenPickerEvent).mockImplementation(async (event, callback) => {
    sendChange = () => callback({ id: 1, event, payload: null as never });
  });
  vi.mocked(invoke).mockImplementation(async (command) => {
    if (command === "picker_state") {
      stateReads++;
      if (stateReads >= 3 && stateReads <= 6) throw new Error("temporary state failure");
      return initial as never;
    }
    if (command === "cancel_link") {
      cancels++;
      return new Promise((_, reject) => { rejectCancel = reject; });
    }
    if (command === "picker_icons") return { a: "data:image/png;base64,AA==" } as never;
    return undefined as never;
  });
  await import("../src/main");
  await vi.waitFor(() => expect(document.querySelector(".browser-name")?.textContent).toBe("Browser"));
  sendChange();
  await vi.waitFor(() => expect(stateReads).toBe(4));
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  expect(cancels).toBe(1);
  await vi.waitFor(() => expect(stateReads).toBe(6));
  rejectCancel(new Error("temporary cancel transport failure"));
  await vi.waitFor(() => expect(document.querySelector<HTMLButtonElement>("button.browser")?.disabled).toBe(false));
  expect(document.querySelector(".status")?.textContent).toContain("temporary cancel transport failure");
});
