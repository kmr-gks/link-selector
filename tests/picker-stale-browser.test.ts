// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listenPickerEvent } from "../src/picker-events";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../src/picker-events", () => ({ listenPickerEvent: vi.fn() }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: "picker-2" }) }));

it("refreshes stale browser choices when communication recovers", async () => {
  document.body.innerHTML = '<main id="app"></main>';
  const initial = { id: 2, url: "https://example.com/", waiting: 0, browsers: [{ id: "old", name: "Old browser" }] };
  const latest = { ...initial, browsers: [{ id: "new", name: "New browser" }] };
  let sendChange!: () => void;
  let stateReads = 0;
  vi.mocked(listenPickerEvent).mockImplementation(async (event, callback) => {
    sendChange = () => callback({ id: 1, event, payload: null as never });
  });
  vi.mocked(invoke).mockImplementation(async (command) => {
    if (command === "picker_state") {
      stateReads++;
      if (stateReads === 2 || stateReads === 3) throw new Error("temporary state failure");
      return (stateReads === 1 ? initial : latest) as never;
    }
    if (command === "open_browser") throw "ブラウザが見つかりませんでした。別のブラウザを選んでください。";
    if (command === "picker_icons") return { old: "data:image/png;base64,AA==" } as never;
    return undefined as never;
  });
  await import("../src/main");
  await vi.waitFor(() => expect(document.querySelector(".browser-name")?.textContent).toBe("Old browser"));
  sendChange();
  await vi.waitFor(() => expect(stateReads).toBe(3));
  document.querySelector<HTMLButtonElement>("button.browser")?.click();
  await vi.waitFor(() => expect(document.querySelector(".status")?.textContent).toContain("別のブラウザ"));
  await vi.waitFor(() => expect(document.querySelector(".browser-name")?.textContent).toBe("New browser"), { timeout: 650 });
});
