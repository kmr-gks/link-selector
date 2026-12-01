// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listenPickerEvent } from "../src/picker-events";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../src/picker-events", () => ({ listenPickerEvent: vi.fn() }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: "picker-2" }) }));

it("keeps focus on the same browser and scroll when the background refresh adds a choice", async () => {
  document.body.innerHTML = '<main id="app"></main>';
  const initial = {
    id: 2, url: "https://example.com/" + "a".repeat(3000), waiting: 0,
    browsers: [{ id: "a", name: "Existing browser" }],
  };
  const latest = { ...initial, browsers: [...initial.browsers, { id: "b", name: "New browser" }] };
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
    if (command === "picker_icons") return { a: "data:image/png;base64,AA==", b: "data:image/png;base64,AA==" } as never;
    return undefined as never;
  });
  await import("../src/main");
  await vi.waitFor(() => expect(document.querySelector(".browser-name")?.textContent).toBe("Existing browser"));
  document.querySelector<HTMLButtonElement>("button.browser")!.focus();
  document.querySelector<HTMLElement>(".link-url")!.scrollTop = 51;
  document.querySelector<HTMLUListElement>("ul")!.scrollTop = 30;

  sendChange();
  await vi.waitFor(() => expect(stateReads).toBe(3));
  expect(document.activeElement?.textContent).toContain("Existing browser");
  await vi.waitFor(() => expect(document.querySelectorAll("button.browser")).toHaveLength(2));
  const currentBrowser = document.querySelector<HTMLButtonElement>("button.browser");
  expect({
    keepsFocus: document.activeElement === currentBrowser,
    urlScroll: document.querySelector<HTMLElement>(".link-url")!.scrollTop,
    listScroll: document.querySelector<HTMLUListElement>("ul")!.scrollTop,
  }).toEqual({ keepsFocus: true, urlScroll: 51, listScroll: 30 });
});
