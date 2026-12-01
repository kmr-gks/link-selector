// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listenPickerEvent } from "../src/picker-events";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../src/picker-events", () => ({ listenPickerEvent: vi.fn() }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: "picker-2" }) }));

it("does not invalidate an in-flight manual reload when event registration succeeds", async () => {
  document.body.innerHTML = '<main id="app"></main>';
  const state = {
    id: 2, url: "https://example.com/", waiting: 0,
    browsers: [{ id: "chosen", name: "Browser" }],
  };
  let finishRegistration!: () => void;
  let finishManualReload!: (view: typeof state) => void;
  let snapshots = 0;
  vi.mocked(listenPickerEvent).mockImplementation(async () => {
    await new Promise<void>((resolve) => { finishRegistration = resolve; });
  });
  vi.mocked(invoke).mockImplementation(async (command) => {
    if (command === "picker_state") {
      snapshots++;
      if (snapshots !== 3) throw new Error("transient IPC failure");
      return new Promise<typeof state>((resolve) => { finishManualReload = resolve; }) as never;
    }
    return undefined as never;
  });

  await import("../src/main");
  await vi.waitFor(() => expect(document.querySelector(".close-load-error")).not.toBeNull());
  document.querySelector<HTMLButtonElement>(".primary")?.click();
  await vi.waitFor(() => expect(snapshots).toBe(3));
  finishRegistration();
  await new Promise((resolve) => setTimeout(resolve, 50));
  finishManualReload(state);
  await vi.waitFor(() => expect(document.querySelector(".browser-name")?.textContent).toBe("Browser"), { timeout: 350 });
});
