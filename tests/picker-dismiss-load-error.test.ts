// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listenPickerEvent } from "../src/picker-events";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../src/picker-events", () => ({ listenPickerEvent: vi.fn() }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: "main", isVisible: async () => true }) }));

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.resetModules();
});

it.each([
  { inFlight: false, nativeClose: false },
  { inFlight: true, nativeClose: false },
  { inFlight: false, nativeClose: true },
  { inFlight: true, nativeClose: true },
])("pauses error retries until reopened with reload pending=$inFlight and title-bar close=$nativeClose", async ({ inFlight, nativeClose }) => {
  vi.useFakeTimers();
  document.body.innerHTML = '<main id="app"></main>';
  const view = { id: 1, url: "https://example.com/", waiting: 0,
    browsers: [{ id: "browser", name: "Browser" }] };
  let reads = 0;
  let reopened = false;
  let reopen!: () => void;
  let notifyHidden!: () => void;
  let finishReload!: () => void;
  vi.mocked(listenPickerEvent).mockImplementation(async (event, callback) => {
    if (event === "picker-changed") {
      reopen = () => callback({ event, id: 1, payload: null as never });
      notifyHidden = () => callback({ event, id: 1, payload: "hidden" as never });
    }
  });
  vi.mocked(invoke).mockImplementation(async (command) => {
    if (command === "picker_state") {
      reads++;
      if (reopened) return view as never;
      if (inFlight && reads === 3) return new Promise(resolve => { finishReload = () => resolve(view as never); });
      throw new Error("IPC temporarily unavailable");
    }
    return {} as never;
  });

  await import("../src/main");
  await vi.advanceTimersByTimeAsync(0);
  expect(reads).toBe(2);
  if (inFlight) document.querySelector<HTMLButtonElement>(".primary")!.click();
  if (nativeClose) notifyHidden();
  else document.querySelector<HTMLButtonElement>(".close-load-error")!.click();
  if (inFlight) finishReload();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(reads).toBe(inFlight ? 3 : 2);
  expect(document.querySelector(".browser")).toBeNull();
  expect(invoke).not.toHaveBeenCalledWith("picker_rendered", { id: 1 });

  reopened = true;
  reopen();
  await vi.advanceTimersByTimeAsync(0);
  expect(document.querySelector(".browser-name")?.textContent).toBe("Browser");
  expect(invoke).toHaveBeenCalledWith("picker_rendered", { id: 1 });
});
