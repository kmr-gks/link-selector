// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listenPickerEvent as listen } from "../src/picker-events";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../src/picker-events", () => ({ listenPickerEvent: vi.fn() }));
const isVisible = vi.hoisted(() => vi.fn<() => Promise<boolean>>().mockResolvedValue(true));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: "main", isVisible }) }));

const request = vi.mocked(invoke);
const link = {
  id: 7,
  url: "https://example.com/path?x=1&y=2",
  waiting: 0,
  browsers: [
    { id: "browser-one", name: "Browser One" },
    { id: "browser-two", name: "Browser Two" },
  ],
};
let emitQueueChange: (finishedId?: number | null) => void;
let emitDeferred: (id: number, count: number) => void;
let picker: typeof link | null;
let failedLaunch: boolean;

function key(name: string, options: KeyboardEventInit = {}) {
  window.dispatchEvent(new KeyboardEvent("keydown", { key: name, ...options }));
}

describe("browser picker", () => {
  beforeAll(async () => {
    document.body.innerHTML = '<main id="app"></main>';
    vi.mocked(listen).mockImplementation(async (event, handler) => {
      if (event === "picker-changed") {
        emitQueueChange = (finishedId) => handler({ event, id: 1, payload: finishedId as never });
      } else if (event === "picker-deferred") {
        emitDeferred = (id, count) => handler({ event, id: 2, payload: [id, count] as never });
      }
      return () => {};
    });
    await import("../src/main");
  });

  beforeEach(async () => {
    picker = { ...link };
    failedLaunch = false;
    request.mockReset();
    request.mockResolvedValueOnce(null as never);
    emitQueueChange();
    await vi.waitFor(() => expect(document.querySelector(".link-url")).toBeNull());
    request.mockClear();
    request.mockImplementation(async (command) => {
      if (command === "picker_state") return picker as never;
      if (command === "open_browser" && failedLaunch) throw "ブラウザを開けませんでした。";
      if (command === "cancel_link") {
        picker = null;
        emitQueueChange();
      }
      return undefined as never;
    });
    emitQueueChange();
    await vi.waitFor(() => expect(document.querySelector("h1")?.textContent).toBe("ブラウザを選択"));
  });

  it("announces recovered links and displays the next link in the main window", async () => {
    emitDeferred(7, 2);
    expect(document.querySelector(".waiting")?.textContent).toContain("2 件");
    expect(document.querySelector(".link-url")?.textContent).toBe(link.url);
    picker = { ...link, id: 8, url: "https://example.com/next", waiting: 1 };
    emitQueueChange();
    await vi.waitFor(() => {
      expect(document.querySelector(".link-url")?.textContent).toBe(picker?.url);
      expect(document.querySelector(".waiting")?.textContent).toContain("1 件");
    });
  });
  it("keeps a notification that arrives before the initial response renders", async () => {
    let resolvePicker!: (value: typeof link) => void;
    const response = new Promise<typeof link>((resolve) => { resolvePicker = resolve; });
    request.mockImplementation(async (command) => {
      if (command === "picker_state") return response as never;
      return undefined as never;
    });
    emitQueueChange();
    emitDeferred(9, 3);
    resolvePicker({ ...link, id: 9, url: "https://example.com/recovered", waiting: 0 });
    await vi.waitFor(() => {
      expect(document.querySelector(".link-url")?.textContent).toBe("https://example.com/recovered");
      expect(document.querySelector(".waiting")?.textContent).toContain("3 件");
    });
    emitDeferred(7, 4);
    expect(document.querySelector(".waiting")?.textContent).toContain("3 件");
  });

  it("preserves an event for an older link promoted after a newer one", async () => {
    picker = { ...link, id: 12, url: "https://example.com/newer", waiting: 0 };
    emitQueueChange();
    await vi.waitFor(() => expect(document.querySelector(".link-url")?.textContent).toBe(picker?.url));
    emitDeferred(12, 1);

    let resolvePicker!: (value: typeof link) => void;
    const response = new Promise<typeof link>((resolve) => { resolvePicker = resolve; });
    request.mockImplementation(async (command) => command === "picker_state" ? response as never : undefined as never);
    emitQueueChange();
    emitDeferred(11, 1);
    emitDeferred(12, 2);
    resolvePicker({ ...link, id: 11, url: "https://example.com/older", waiting: 0 });
    await vi.waitFor(() => expect(document.querySelector(".link-url")?.textContent).toBe("https://example.com/older"));
    expect(document.querySelector(".waiting")?.textContent).toContain("1 件");
  });

  it("can dismiss the picker while the browser launch is still awaiting a response", async () => {
    let completeLaunch!: () => void;
    const launch = new Promise<void>((resolve) => { completeLaunch = resolve; });
    request.mockImplementation(async (command) => {
      if (command === "picker_state") return picker as never;
      if (command === "open_browser") return launch as never;
      if (command === "cancel_link") {
        picker = null;
        emitQueueChange();
      }
      return undefined as never;
    });
    key("1");
    await vi.waitFor(() => expect(request).toHaveBeenCalledWith("open_browser", { id: 7, browserId: "browser-one" }));
    key("2");
    expect(request.mock.calls.filter(([command]) => command === "open_browser")).toHaveLength(1);
    key("Escape");
    await vi.waitFor(() => expect(document.querySelector(".link-url")).toBeNull());
    expect(request).toHaveBeenCalledWith("cancel_link", { id: 7, browserId: undefined });
    completeLaunch();
  });

  it("keeps launch progress and disables browser choices while copying the link", async () => {
    let failLaunch!: (error: string) => void;
    const launch = new Promise<void>((_, reject) => { failLaunch = reject; });
    request.mockImplementation(async (command) => {
      if (command === "open_browser") return launch as never;
      return undefined as never;
    });

    const choices = Array.from(document.querySelectorAll<HTMLButtonElement>(".browser"));
    choices[0].click();
    expect(choices.every((choice) => choice.disabled)).toBe(true);
    choices[1].click();
    key("2");
    expect(request.mock.calls.filter(([command]) => command === "open_browser")).toHaveLength(1);

    const copy = document.querySelector<HTMLButtonElement>(".actions button")!;
    expect(copy.disabled).toBe(false);
    copy.click();
    await vi.waitFor(() => expect(document.querySelector(".status")?.textContent).toContain("リンクをコピーしました。"));
    expect(document.querySelector(".status")?.textContent).toContain("ブラウザを起動しています。");
    expect(choices.every((choice) => choice.disabled)).toBe(true);

    failLaunch("ブラウザを開けませんでした。");
    await vi.waitFor(() => expect(document.querySelector(".status")?.textContent).toBe("ブラウザを開けませんでした。"));
    expect(choices.every((choice) => !choice.disabled)).toBe(true);
  });

  it("keeps a processed link unavailable while its replacement is loading", async () => {
    let resolveNext!: (view: typeof link) => void;
    const next = new Promise<typeof link>((resolve) => { resolveNext = resolve; });
    request.mockImplementation(async (command) => {
      if (command === "picker_state") return next as never;
      if (command === "open_browser") emitQueueChange();
      return undefined as never;
    });
    const choice = document.querySelector<HTMLButtonElement>(".browser")!;
    choice.click();
    await vi.waitFor(() => expect(document.querySelector(".status")?.textContent).toBe(""));
    expect(choice.disabled).toBe(true);
    const copy = document.querySelector<HTMLButtonElement>(".copy-link")!;
    expect(copy.disabled).toBe(true);
    copy.dispatchEvent(new MouseEvent("click"));
    expect(request).not.toHaveBeenCalledWith("copy_link", { id: 7 });
    choice.click();
    key("1");
    expect(request.mock.calls.filter(([command]) => command === "open_browser")).toHaveLength(1);
    resolveNext({ ...link, id: 8, url: "https://example.com/next" });
    await vi.waitFor(() => {
      expect(document.querySelector(".link-url")?.textContent).toBe("https://example.com/next");
      expect(document.querySelector<HTMLButtonElement>(".browser")?.disabled).toBe(false);
      expect(document.querySelector<HTMLButtonElement>(".copy-link")?.disabled).toBe(false);
      expect(request).toHaveBeenCalledWith("picker_rendered", { id: 8 });
    });
  });

  it.each([false, true])("disables copying as soon as the native picker advances (launch: %s)", async (launch) => {
    let showNext!: (view: typeof link) => void;
    let completeLaunch!: () => void;
    const next = new Promise<typeof link>((resolve) => { showNext = resolve; });
    const opened = new Promise<void>((resolve) => { completeLaunch = resolve; });
    request.mockImplementation(async (command) => {
      if (command === "picker_state") return next as never;
      if (command === "open_browser") {
        emitQueueChange(7);
        return opened as never;
      }
      return undefined as never;
    });
    if (launch) key("1");
    else emitQueueChange(7);

    const copy = document.querySelector<HTMLButtonElement>(".copy-link")!;
    expect(copy.disabled).toBe(true);
    copy.dispatchEvent(new MouseEvent("click"));
    expect(request).not.toHaveBeenCalledWith("copy_link", { id: 7 });

    completeLaunch();
    showNext({ ...link, id: 8 });
    await vi.waitFor(() => expect(document.querySelector<HTMLButtonElement>(".copy-link")?.disabled).toBe(false));
  });

  it("blocks browser choices and repeated cancellation until the cancelled picker is replaced", async () => {
    let completeCancellation!: () => void;
    const cancellation = new Promise<void>((resolve) => { completeCancellation = resolve; });
    request.mockImplementation((command) => {
      if (command === "picker_state") return Promise.resolve(picker as never);
      if (command === "cancel_link") return cancellation as never;
      return Promise.resolve(undefined as never);
    });

    key("Escape");
    key("Escape");
    key("1");
    document.querySelector<HTMLButtonElement>(".browser")!.click();
    expect(request.mock.calls.filter(([command]) => command === "cancel_link")).toHaveLength(1);
    expect(request).not.toHaveBeenCalledWith("open_browser", expect.anything());

    completeCancellation();
    await cancellation;
    key("1");
    expect(request).not.toHaveBeenCalledWith("open_browser", expect.anything());

    picker = { ...link, id: 8, url: "https://example.com/promoted" };
    emitQueueChange();
    await vi.waitFor(() => expect(document.querySelector(".link-url")?.textContent).toBe(picker?.url));
    key("1");
    expect(request).toHaveBeenCalledWith("open_browser", { id: 8, browserId: "browser-one" });
  });

  it("allows selection again if cancelling the current link fails", async () => {
    request.mockRejectedValueOnce(new Error("キャンセルできませんでした。"));
    key("Escape");
    await vi.waitFor(() => expect(document.querySelector(".status")?.textContent).toContain("キャンセルできませんでした。"));
    key("1");
    expect(request).toHaveBeenCalledWith("open_browser", { id: 7, browserId: "browser-one" });
  });

  it("loads the promoted link after a temporary state error", async () => {
    let failNextRead = false;
    request.mockImplementation(async (command) => {
      if (command === "cancel_link") {
        picker = { ...link, id: 10, url: "https://example.com/promoted" };
        failNextRead = true;
        emitQueueChange();
      }
      if (command === "picker_state") {
        if (failNextRead) {
          failNextRead = false;
          throw new Error("read temporarily unavailable");
        }
        return picker as never;
      }
      return undefined as never;
    });
    key("Escape");
    await vi.waitFor(() => expect(document.querySelector(".link-url")?.textContent).toBe("https://example.com/promoted"));
    key("1");
    expect(request).toHaveBeenCalledWith("open_browser", { id: 10, browserId: "browser-one" });
  });

  it("offers a retry when the next picker state remains unavailable", async () => {
    let unavailable = true;
    request.mockImplementation(async (command) => {
      if (command === "picker_state") {
        if (unavailable) throw new Error("state unavailable");
        return { ...link, id: 11 } as never;
      }
      return undefined as never;
    });
    emitQueueChange(link.id);
    await vi.waitFor(() => expect(document.querySelector('[role="alert"]')).not.toBeNull());
    key("1");
    expect(request).not.toHaveBeenCalledWith("open_browser", expect.anything());
    key("Escape");
    expect(request).toHaveBeenCalledWith("close_picker_error");
    expect(request).not.toHaveBeenCalledWith("cancel_link", expect.anything());
    unavailable = false;
    document.querySelector<HTMLButtonElement>("button.primary")!.click();
    await vi.waitFor(() => expect(document.querySelector(".link-url")).not.toBeNull());
    key("1");
    expect(request).toHaveBeenCalledWith("open_browser", { id: 11, browserId: "browser-one" });
  });

  it("shows the link and opens the browser assigned to a number key", async () => {
    expect(document.querySelector(".subtitle")?.textContent).toBe(link.url);
    key("2");
    await vi.waitFor(() => expect(request).toHaveBeenCalledWith("open_browser", { id: 7, browserId: "browser-two" }));
  });

  it("shows working browser buttons while the icons are still loading", async () => {
    let completeIcons!: (icons: Record<string, string>) => void;
    const pendingIcons = new Promise<Record<string, string>>((resolve) => {
      completeIcons = resolve;
    });
    request.mockImplementation(async (command) => {
      if (command === "picker_state") return picker as never;
      if (command === "picker_icons") return pendingIcons as never;
      return undefined as never;
    });
    picker = { ...link, browsers: [{ id: "browser-one", name: "Browser One" }] };
    emitQueueChange();
    await vi.waitFor(() => expect(request).toHaveBeenCalledWith("picker_icons", { id: 7 }));
    expect(document.querySelector(".browser-icon")).toBeInstanceOf(HTMLSpanElement);
    key("1");
    await vi.waitFor(() => expect(request).toHaveBeenCalledWith("open_browser", { id: 7, browserId: "browser-one" }));

    const source = "data:image/png;base64,iVBORw0KGgo=";
    completeIcons({ "browser-one": source });
    await vi.waitFor(() => expect(document.querySelector<HTMLImageElement>("img.browser-icon")?.src).toBe(source));
  });

  it("keeps the full URL in a keyboard-accessible region", async () => {
    const url = `https://example.com/${"a".repeat(3000)}?end=visible`;
    picker = { ...link, url };
    emitQueueChange();
    await vi.waitFor(() => {
      const region = document.querySelector<HTMLElement>('[aria-label="開くリンク"]');
      expect(region?.textContent).toBe(url);
      expect(region?.tabIndex).toBe(0);
    });
  });

  it("preserves URL scroll and focus when the same picker is brought forward", async () => {
    const url = `https://example.com/${"a".repeat(3000)}`;
    picker = { ...link, url };
    emitQueueChange();
    await vi.waitFor(() => expect(document.querySelector(".link-url")?.textContent).toBe(url));
    const region = document.querySelector<HTMLElement>(".link-url")!;
    region.focus();
    region.scrollTop = 160;

    picker = { ...picker, waiting: 1 };
    emitQueueChange(null);
    await vi.waitFor(() => expect(document.querySelector(".waiting")?.textContent).toContain("1 件"));
    expect(document.activeElement).toBe(region);
    expect(region.scrollTop).toBe(160);

    picker = { ...picker, browsers: [{ id: "replacement", name: "Replacement Browser" }] };
    emitQueueChange(null);
    await vi.waitFor(() => expect(document.querySelector(".browser-name")?.textContent).toBe("Replacement Browser"));
  });

  it.each([
    { failFit: true, failIcons: true },
    { failFit: true, failIcons: false },
    { failFit: false, failIcons: true },
  ])("retries only failed native effects on reopen ($failFit, $failIcons)", async ({ failFit, failIcons }) => {
    picker = { ...link, id: 70, url: `https://example.com/${"a".repeat(3000)}` };
    let fitAttempts = 0;
    let iconAttempts = 0;
    request.mockImplementation(async (command, args) => {
      if (command === "picker_state") return picker as never;
      if (command === "fit_picker" && (args as { id: number }).id === 70) {
        if (++fitAttempts === 1 && failFit) throw new Error("resize unavailable");
      }
      if (command === "picker_icons" && (args as { id: number }).id === 70) {
        if (++iconAttempts === 1 && failIcons) throw new Error("icons unavailable");
        const icon = "data:image/png;base64,iVBORw0KGgo=";
        return { "browser-one": icon, "browser-two": icon } as never;
      }
      return undefined as never;
    });
    emitQueueChange();
    await vi.waitFor(() => expect(iconAttempts).toBe(1));
    expect(fitAttempts).toBe(1);
    const region = document.querySelector<HTMLElement>(".link-url")!;
    const browserList = document.querySelector<HTMLElement>(".browsers")!;
    region.focus();
    region.scrollTop = 120;
    browserList.scrollTop = 30;

    emitQueueChange(null);
    await vi.waitFor(() => {
      expect(fitAttempts).toBe(failFit ? 2 : 1);
      expect(iconAttempts).toBe(failIcons ? 2 : 1);
      expect(document.querySelector("img.browser-icon")).not.toBeNull();
    });
    expect(document.activeElement).toBe(region);
    expect(region.scrollTop).toBe(120);
    expect(browserList.scrollTop).toBe(30);

    picker.waiting = 1;
    emitQueueChange(null);
    await vi.waitFor(() => expect(document.querySelector(".waiting")?.textContent).toContain("1 件"));
    // A changed waiting count can request a grow-only fit, but a successful initial fit and icons stay cached.
    expect(request.mock.calls.filter(([command, args]) =>
      command === "fit_picker" && (args as { id: number; growOnly?: boolean }).id === 70 &&
      !(args as { growOnly?: boolean }).growOnly)).toHaveLength(failFit ? 2 : 1);
    expect(iconAttempts).toBe(failIcons ? 2 : 1);
  });

  it("retries a failed fit for a waiting notice without re-rendering the picker", async () => {
    let growthAttempts = 0;
    request.mockImplementation(async (command, args) => {
      if (command === "picker_state") return { ...link, waiting: 1 } as never;
      if (command === "fit_picker" && (args as { growOnly?: boolean }).growOnly) {
        if (++growthAttempts === 1) throw new Error("resize unavailable");
      }
      return undefined as never;
    });
    const region = document.querySelector(".link-url");
    emitDeferred(7, 1);
    await vi.waitFor(() => expect(growthAttempts).toBe(1));
    emitQueueChange(null);
    await vi.waitFor(() => expect(growthAttempts).toBe(2));
    expect(document.querySelector(".link-url")).toBe(region);
  });

  it("requests more height when a later notice reduces the list viewport", () => {
    const scrollHeight = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get")
      .mockImplementation(function (this: HTMLElement) {
        return this.classList.contains("browsers") ? 423 : 663;
      });
    const clientHeight = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400);
    try {
      request.mockClear();
      emitDeferred(7, 1);
      emitDeferred(7, 1);
      expect(request).toHaveBeenCalledExactlyOnceWith("fit_picker", { contentHeight: 686, viewportHeight: window.innerHeight, id: 7, growOnly: true });
    } finally {
      scrollHeight.mockRestore();
      clientHeight.mockRestore();
    }
  });

  it("requests space for browser rows below the fold", async () => {
    const scrollHeight = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get")
      .mockImplementation(function (this: HTMLElement) {
        return this.classList.contains("browsers") ? 456 : 465;
      });
    const clientHeight = vi.spyOn(HTMLElement.prototype, "clientHeight", "get")
      .mockReturnValue(300);
    try {
      picker = { ...link, browsers: [...link.browsers, { id: "third", name: "Third Browser" }] };
      emitQueueChange();
      await vi.waitFor(() => expect(request).toHaveBeenCalledWith("fit_picker", { contentHeight: 621, viewportHeight: window.innerHeight, id: 7, growIfPresented: true }));
    } finally {
      scrollHeight.mockRestore();
      clientHeight.mockRestore();
    }
  });

  it("ignores modifier shortcuts and cancels the active link on Escape", async () => {
    key("1", { metaKey: true });
    expect(request).not.toHaveBeenCalledWith("open_browser", expect.anything());
    key("Escape");
    await vi.waitFor(() => expect(request).toHaveBeenCalledWith("cancel_link", { id: 7 }));
  });

  it("allows recovery after a browser launch fails", async () => {
    failedLaunch = true;
    key("1");
    await vi.waitFor(() => expect(document.querySelector(".status")?.textContent).toContain("開けません"));
    failedLaunch = false;
    key("2");
    await vi.waitFor(() => expect(request).toHaveBeenCalledWith("open_browser", { id: 7, browserId: "browser-two" }));
  });

  it("requests enough height to keep the browser list visible after copying", async () => {
    const scrollHeight = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get")
      .mockImplementation(function (this: HTMLElement) {
        return this.classList.contains("browsers") ? 423 : 663;
      });
    const clientHeight = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(408);
    try {
      request.mockClear();
      document.querySelector<HTMLButtonElement>(".actions button")!.click();
      await vi.waitFor(() => {
        expect(document.querySelector(".status")?.textContent).toBe("リンクをコピーしました。");
        expect(request).toHaveBeenCalledWith("fit_picker", { contentHeight: 678, viewportHeight: window.innerHeight, id: 7, growOnly: true });
      });
    } finally {
      scrollHeight.mockRestore();
      clientHeight.mockRestore();
    }
  });

  it("allows copying a link even when no browsers are available", async () => {
    picker = { ...link, browsers: [] };
    emitQueueChange();
    await vi.waitFor(() => expect(document.querySelectorAll(".browser")).toHaveLength(0));
    document.querySelector<HTMLButtonElement>(".actions button")!.click();
    await vi.waitFor(() => expect(request).toHaveBeenCalledWith("copy_link", { id: 7 }));
  });
});

describe("main picker initialization", () => {
  const queueChanged = "picker-changed";
  const pickerDeferred = "picker-deferred";
  const subscribe = vi.mocked(listen);
  const subscriptions = new Map<string, (payload: unknown) => void>();
  let failEvent: string;
  let failuresRemaining: number;
  let windowListeners: ReturnType<typeof vi.spyOn<typeof window, "addEventListener">>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetModules();
    windowListeners = vi.spyOn(window, "addEventListener");
    document.body.innerHTML = '<main id="app"></main>';
    subscriptions.clear();
    isVisible.mockReset().mockResolvedValue(true);
    subscribe.mockReset();
    subscribe.mockImplementation(async (event, handler) => {
      if (event === failEvent && failuresRemaining > 0) {
        failuresRemaining--;
        throw new Error("event subscription unavailable");
      }
      subscriptions.set(event, (payload) => handler({ event, id: 1, payload: payload as never }));
      return () => {};
    });
    request.mockReset();
    request.mockImplementation(async (command) => {
      if (command === "picker_state") return { ...link, browsers: [], waiting: 2 } as never;
      return undefined as never;
    });
  });

  afterEach(() => {
    for (const [event, listener, options] of windowListeners.mock.calls) {
      window.removeEventListener(event, listener, options);
    }
    windowListeners.mockRestore();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("waits to load the first snapshot when the title bar closes during registration", async () => {
    let visible = true;
    isVisible.mockImplementation(async () => visible);
    let finishRegistration!: () => void;
    const registration = new Promise<void>((resolve) => { finishRegistration = resolve; });
    const subscribeNormally = subscribe.getMockImplementation()!;
    subscribe.mockImplementation(async (event, handler) => {
      if (event === queueChanged) await registration;
      return subscribeNormally(event, handler);
    });

    await import("../src/main");
    await vi.advanceTimersByTimeAsync(0);
    expect(subscriptions.has(queueChanged)).toBe(false);
    expect(document.querySelector('[role="alert"]')).toBeNull();
    visible = false;
    finishRegistration();
    await vi.advanceTimersByTimeAsync(5000);
    expect(request).not.toHaveBeenCalledWith("picker_state");
    expect(request).not.toHaveBeenCalledWith("picker_rendered", { id: link.id });
    expect(request).not.toHaveBeenCalledWith("fit_picker", expect.anything());

    visible = true;
    subscriptions.get(queueChanged)!(null);
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector(".link-url")?.textContent).toBe(link.url);
    expect(request.mock.calls.filter(([command]) => command === "picker_state")).toEqual([["picker_state"]]);
  });

  it.each(["automatic retry", "manual reload"])("shows a visibility error before %s", async (trigger) => {
    isVisible.mockRejectedValueOnce(new Error("visibility unavailable"));
    await import("../src/main");
    await vi.advanceTimersByTimeAsync(0);

    expect(document.querySelector('[role="alert"]')?.textContent).toBe("選択画面を初期化できませんでした。");
    const reload = document.querySelector<HTMLButtonElement>("button.primary")!;
    expect(reload.textContent).toBe("再読み込み");
    expect(request).not.toHaveBeenCalledWith("picker_state");
    expect(isVisible).toHaveBeenCalledTimes(1);

    if (trigger === "manual reload") reload.click();
    await vi.advanceTimersByTimeAsync(trigger === "manual reload" ? 0 : 250);
    expect(document.querySelector(".link-url")?.textContent).toBe(link.url);
    expect(document.querySelector('[role="alert"]')).toBeNull();
    await vi.advanceTimersByTimeAsync(4000);
    expect(isVisible).toHaveBeenCalledTimes(2);
    expect(request.mock.calls.filter(([command]) => command === "picker_state")).toEqual([["picker_state"]]);
  });

  it("keeps system settings accessible while visibility checks fail on a launch without a link", async () => {
    request.mockResolvedValue(null as never);
    isVisible.mockRejectedValue(new Error("visibility unavailable"));
    await import("../src/main");
    await vi.advanceTimersByTimeAsync(5000);

    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    const settings = Array.from(document.querySelectorAll("button"))
      .find((control) => control.textContent === "システム設定を開く");
    expect(settings).toBeDefined();
    settings!.click();
    expect(request).toHaveBeenCalledWith("open_settings");

    isVisible.mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(4000);
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(document.querySelector("button.primary")?.textContent).toBe("システム設定を開く");
  });

  const settings = () => document.querySelector<HTMLButtonElement>(".open-settings")!;

  it("clears a stale settings error after successful retry following initialization recovery", async () => {
    isVisible.mockRejectedValueOnce(new Error("visibility unavailable")).mockResolvedValue(true);
    let attempts = 0;
    request.mockImplementation(async (cmd) => {
      if (cmd === "open_settings" && ++attempts === 1) throw new Error("システム設定を開けませんでした。");
      return null;
    });
    await import("../src/main");
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    settings().click();
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector(".status")?.textContent).toContain("システム設定を開けませんでした。");

    await vi.advanceTimersByTimeAsync(250);
    expect(document.querySelector('[role="alert"]')).toBeNull();
    settings().click();
    await vi.advanceTimersByTimeAsync(0);
    expect(attempts).toBe(2);
    expect(document.querySelector(".status")?.textContent).toBe("");
  });

  it("preserves the chosen settings action when initial visibility fails", async () => {
    let failVisibility!: (error: Error) => void;
    let failSettings!: (error: Error) => void;
    isVisible.mockImplementationOnce(() => new Promise((_, reject) => { failVisibility = reject; }))
      .mockResolvedValue(true);
    request.mockImplementation(async (cmd) => {
      if (cmd === "open_settings") return new Promise((_, reject) => { failSettings = reject; });
      return null;
    });
    await import("../src/main");
    await vi.advanceTimersByTimeAsync(0);
    settings().focus();
    settings().click();
    expect(document.activeElement).toBe(settings());

    failVisibility(new Error("visibility unavailable"));
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    expect.soft(document.activeElement).toBe(settings());

    failSettings(new Error("システム設定を開けませんでした。"));
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector(".status")?.textContent).toContain("システム設定を開けませんでした。");
  });

  it("keeps Settings focused when initialization recovers without a link", async () => {
    isVisible.mockRejectedValueOnce(new Error("visibility unavailable"));
    request.mockResolvedValue(null as never);
    await import("../src/main");
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    document.querySelector<HTMLButtonElement>(".open-settings")!.focus();

    await vi.advanceTimersByTimeAsync(250);

    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(document.activeElement).toBe(document.querySelector(".open-settings"));
  });

  it("reports a settings error after the first snapshot leaves the app in Settings", async () => {
    let finishVisibility!: (visible: boolean) => void;
    let rejectSettings!: (error: Error) => void;
    isVisible.mockImplementation(() => new Promise((resolve) => { finishVisibility = resolve; }));
    request.mockImplementation(async (command) => {
      if (command === "open_settings") return new Promise((_, reject) => { rejectSettings = reject; });
      return null as never;
    });
    await import("../src/main");
    await vi.advanceTimersByTimeAsync(0);
    document.querySelector<HTMLButtonElement>(".open-settings")!.click();

    finishVisibility(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(request).toHaveBeenCalledWith("picker_state");
    expect(document.querySelector(".link-url")).toBeNull();
    rejectSettings(new Error("システム設定を開けませんでした。"));
    await vi.advanceTimersByTimeAsync(0);

    expect(document.querySelector(".status")?.textContent).toContain("システム設定を開けませんでした。");
  });

  it.each(["initialization screen", "recovered picker"])("keeps a settings error scoped to its %s", async (screen) => {
    isVisible.mockRejectedValueOnce(new Error("visibility unavailable"));
    let resolvePicker!: () => void;
    let rejectSettings!: (error: Error) => void;
    request.mockImplementation(async (command) => {
      if (command === "picker_state") {
        return new Promise((resolve) => { resolvePicker = () => resolve(link as never); });
      }
      if (command === "open_settings") {
        return new Promise((_, reject) => { rejectSettings = reject; });
      }
      return undefined as never;
    });
    await import("../src/main");
    await vi.advanceTimersByTimeAsync(250);

    const settings = Array.from(document.querySelectorAll("button"))
      .find((control) => control.textContent === "システム設定を開く");
    expect(settings).toBeDefined();
    settings!.click();
    if (screen === "recovered picker") {
      resolvePicker();
      await vi.advanceTimersByTimeAsync(0);
      expect(document.querySelector(".link-url")?.textContent).toBe(link.url);
    }

    rejectSettings(new Error("システム設定を開けませんでした。"));
    await vi.advanceTimersByTimeAsync(0);
    const status = document.querySelector(".status")?.textContent;
    if (screen === "initialization screen") {
      expect(status).toContain("システム設定を開けませんでした。");
    } else {
      expect(status).toBe("");
      expect(request).not.toHaveBeenCalledWith("fit_picker", expect.objectContaining({ growOnly: true }));
    }
  });

  it.each(["close button", "title bar"])("pauses visibility retries when closed through the %s", async (control) => {
    isVisible.mockRejectedValueOnce(new Error("visibility unavailable"));
    await import("../src/main");
    await vi.advanceTimersByTimeAsync(0);
    expect(isVisible).toHaveBeenCalledTimes(1);

    if (control === "close button") {
      const close = document.querySelector<HTMLButtonElement>(".close-load-error");
      expect(close).not.toBeNull();
      close!.click();
      expect(request).toHaveBeenCalledWith("close_picker_error");
    } else {
      subscriptions.get(queueChanged)!("hidden");
    }
    await vi.advanceTimersByTimeAsync(4000);
    expect(isVisible).toHaveBeenCalledTimes(1);
    expect(request).not.toHaveBeenCalledWith("picker_state");
    expect(request).not.toHaveBeenCalledWith("picker_rendered", { id: link.id });

    subscriptions.get(queueChanged)!(null);
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector(".link-url")?.textContent).toBe(link.url);
    expect(request.mock.calls.filter(([command]) => command === "picker_state")).toEqual([["picker_state"]]);
  });

  it.each([queueChanged, pickerDeferred])("retries a transient failure in %s", async (event) => {
    failEvent = event;
    failuresRemaining = 1;
    await import("../src/main");
    await vi.waitFor(() => expect(document.querySelector(".link-url")?.textContent).toBe(link.url));

    expect(subscribe.mock.calls.filter(([name]) => name === event)).toHaveLength(2);
    expect(subscribe.mock.calls.filter(([name]) => name !== event)).toHaveLength(1);
    expect(request).toHaveBeenCalledWith("picker_state");
  });

  it("keeps showing links when only the deferred notification fails", async () => {
    failEvent = pickerDeferred;
    failuresRemaining = Infinity;
    request.mockResolvedValueOnce(link as never);
    await import("../src/main");
    await vi.waitFor(() => expect(document.querySelector("button.browser")).not.toBeNull());
    request.mockResolvedValueOnce({ ...link, id: 8, url: "https://example.com/next" } as never);
    subscriptions.get(queueChanged)!(undefined);
    await vi.waitFor(() => expect(document.querySelector(".link-url")?.textContent).toBe("https://example.com/next"));
  });

  it("recovers the deferred notification subscription without changing the current link", async () => {
    failEvent = pickerDeferred;
    failuresRemaining = 2;
    request.mockImplementation(async (command) => {
      if (command === "picker_state") return { ...link } as never;
      if (command === "picker_waiting") return [link.id, 1] as never;
      return undefined as never;
    });

    await import("../src/main");
    await vi.waitFor(() => expect(document.querySelector(".link-url")?.textContent).toBe(link.url));
    expect(subscribe.mock.calls.filter(([name]) => name === pickerDeferred)).toHaveLength(2);
    expect(request).not.toHaveBeenCalledWith("picker_waiting");
    await vi.advanceTimersByTimeAsync(250);

    expect(document.querySelector(".waiting")?.textContent).toContain("1 件");
    subscriptions.get(pickerDeferred)!([link.id, 2]);
    expect(document.querySelector(".waiting")?.textContent).toContain("2 件");
    await vi.advanceTimersByTimeAsync(4000);
    expect(subscribe.mock.calls.filter(([name]) => name === pickerDeferred)).toHaveLength(3);
    expect(request.mock.calls.filter(([command]) => command === "picker_state")).toEqual([["picker_state"]]);
  });

  it("retries a failed waiting-count lookup after the listener recovers", async () => {
    failEvent = pickerDeferred;
    failuresRemaining = 2;
    let lookups = 0;
    request.mockImplementation(async (command) => {
      if (command === "picker_state") return { ...link } as never;
      if (command === "picker_waiting") {
        if (++lookups === 1) throw new Error("temporary IPC failure");
        return [link.id, 2] as never;
      }
      return undefined as never;
    });

    await import("../src/main");
    await vi.waitFor(() => expect(document.querySelector(".link-url")?.textContent).toBe(link.url));
    await vi.advanceTimersByTimeAsync(250);
    expect(lookups).toBe(1);
    await vi.advanceTimersByTimeAsync(250);
    expect(document.querySelector(".waiting")?.textContent).toContain("2 件");
    await vi.advanceTimersByTimeAsync(4000);
    expect(lookups).toBe(2);
  });

  it("reconciles links queued before the deferred listener registers", async () => {
    let finishSubscription!: () => void;
    const deferredSubscription = new Promise<() => void>((resolve) => {
      finishSubscription = () => resolve(() => {});
    });
    subscribe.mockImplementation(async (event) =>
      event === pickerDeferred ? deferredSubscription : () => {});
    request.mockImplementation(async (command) => {
      if (command === "picker_state") return { ...link, waiting: 0 } as never;
      if (command === "picker_waiting") return [link.id, 1] as never;
      return undefined as never;
    });
    await import("../src/main");
    await vi.waitFor(() => expect(document.querySelector(".link-url")?.textContent).toBe(link.url));
    expect(document.querySelector(".waiting")?.textContent).toBe("");
    expect(request).not.toHaveBeenCalledWith("picker_waiting");

    const originalButton = document.querySelector("button.browser");
    finishSubscription();
    await vi.waitFor(() => expect(document.querySelector(".waiting")?.textContent).toContain("1 件"));
    expect(request.mock.calls.filter(([command]) => command === "picker_waiting")).toEqual([["picker_waiting"]]);
    expect(document.querySelector("button.browser")).toBe(originalButton);
    expect(request.mock.calls.filter(([command]) => command === "picker_state")).toEqual([["picker_state"]]);
  });

  it.each(["focus", "timer"])("recovers initial subscriptions through %s without a manual reload", async (trigger) => {
    isVisible.mockResolvedValue(true);
    failEvent = queueChanged;
    failuresRemaining = 2;
    await import("../src/main");
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("初期化できません");
    if (trigger === "focus") window.dispatchEvent(new Event("focus"));
    else await vi.advanceTimersByTimeAsync(250);
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector(".link-url")?.textContent).toBe(link.url);
    await vi.advanceTimersByTimeAsync(4000);

    expect(subscribe.mock.calls.filter(([name]) => name === queueChanged)).toHaveLength(3);
    expect(request.mock.calls.filter(([command]) => command === "picker_state")).toEqual([["picker_state"]]);
  });

  it.each([false, true])("defers candidate loading after an initialization error is hidden (reopen during visibility check: %s)", async (earlyReopen) => {
    let resolveVisibility!: (visible: boolean) => void;
    isVisible.mockImplementation(() => new Promise((resolve) => { resolveVisibility = resolve; }));
    failEvent = queueChanged;
    failuresRemaining = 2;
    await import("../src/main");
    await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain("初期化できません"));
    expect(subscriptions.has(queueChanged)).toBe(false);

    // The title bar hides the main window before its event listener exists.
    await vi.advanceTimersByTimeAsync(250);
    expect(resolveVisibility).toBeDefined();
    expect(request).not.toHaveBeenCalledWith("picker_state");
    if (earlyReopen) subscriptions.get(queueChanged)!(null);
    resolveVisibility(false);
    await vi.advanceTimersByTimeAsync(4000);
    if (!earlyReopen) {
      expect(request).not.toHaveBeenCalledWith("picker_state");
      expect(request).not.toHaveBeenCalledWith("picker_rendered", { id: link.id });
      expect(request).not.toHaveBeenCalledWith("fit_picker", expect.anything());
      subscriptions.get(queueChanged)!(null);
    }
    await vi.waitFor(() => expect(document.querySelector(".link-url")?.textContent).toBe(link.url));
    expect(request.mock.calls.filter(([command]) => command === "picker_state")).toEqual([["picker_state"]]);
  });

  it.each(["window restored", "manual reload after visibility failure"])("resumes initialization on %s", async (trigger) => {
    failEvent = queueChanged;
    failuresRemaining = 2;
    isVisible.mockReset().mockResolvedValue(true);
    if (trigger === "window restored") isVisible.mockResolvedValueOnce(false);
    else isVisible.mockRejectedValueOnce(new Error("visibility unavailable"));

    await import("../src/main");
    await vi.advanceTimersByTimeAsync(250);
    expect(isVisible).toHaveBeenCalledTimes(1);
    expect(request).not.toHaveBeenCalledWith("picker_state");
    if (trigger === "window restored") window.dispatchEvent(new Event("focus"));
    else document.querySelector<HTMLButtonElement>("button.primary")!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector(".link-url")?.textContent).toBe(link.url);
    await vi.advanceTimersByTimeAsync(4000);
    expect(isVisible).toHaveBeenCalledTimes(2);
    expect(request.mock.calls.filter(([command]) => command === "picker_state")).toEqual([["picker_state"]]);
  });

  it.each(["before subscription", "during candidate read"])("pauses initialization when closed %s", async (when) => {
    failEvent = queueChanged;
    failuresRemaining = 2;
    let visible = true;
    isVisible.mockImplementation(async () => visible);
    let finishFirstRead: ((view: typeof link) => void) | undefined;
    let reads = 0;
    request.mockImplementation(async (command) => {
      if (command === "close_picker_error") visible = false;
      if (command === "picker_state") {
        if (++reads === 1 && when === "during candidate read") {
          return new Promise<typeof link>((resolve) => { finishFirstRead = resolve; }) as never;
        }
        return link as never;
      }
      return undefined as never;
    });

    await import("../src/main");
    await vi.advanceTimersByTimeAsync(when === "during candidate read" ? 250 : 0);
    expect(reads).toBe(when === "during candidate read" ? 1 : 0);
    document.querySelector<HTMLButtonElement>(".close-load-error")!.click();
    expect(request).toHaveBeenCalledWith("close_picker_error");
    finishFirstRead?.(link);
    await vi.advanceTimersByTimeAsync(4000);
    expect(reads).toBe(when === "during candidate read" ? 1 : 0);
    expect(document.querySelector(".browser")).toBeNull();
    expect(request).not.toHaveBeenCalledWith("picker_rendered", { id: link.id });
    expect(request).not.toHaveBeenCalledWith("fit_picker", expect.anything());

    visible = true;
    subscriptions.get(queueChanged)!(null);
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector(".link-url")?.textContent).toBe(link.url);
  });

  it("reconciles a reopen that happens before the initialization subscription recovers", async () => {
    let visible = true;
    isVisible.mockImplementation(async () => visible);
    failEvent = queueChanged;
    failuresRemaining = 2;
    request.mockImplementation(async (command) => {
      if (command === "close_picker_error") visible = false;
      if (command === "picker_state") return link as never;
      return undefined as never;
    });

    await import("../src/main");
    await vi.advanceTimersByTimeAsync(0);
    document.querySelector<HTMLButtonElement>(".close-load-error")!.click();
    expect(visible).toBe(false);
    expect(subscriptions.has(queueChanged)).toBe(false);

    visible = true;
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector(".link-url")?.textContent).toBe(link.url);
    expect(request.mock.calls.filter(([command]) => command === "picker_state")).toEqual([["picker_state"]]);
  });

  it("recovers manually after a persistent failure while retaining the working subscription", async () => {
    isVisible.mockResolvedValue(true);
    failEvent = queueChanged;
    failuresRemaining = Infinity;
    await import("../src/main");
    await vi.waitFor(() => {
      expect(document.querySelector('[role="alert"]')?.textContent).toBe("選択画面を初期化できませんでした。");
    });
    expect(request).not.toHaveBeenCalledWith("picker_state");

    failuresRemaining = 0;
    const retry = document.querySelector<HTMLButtonElement>("button.primary")!;
    expect(retry.textContent).toBe("再読み込み");
    retry.click();
    retry.click();
    await vi.waitFor(() => expect(document.querySelector(".link-url")?.textContent).toBe(link.url));
    expect(subscribe.mock.calls.filter(([name]) => name === queueChanged)).toHaveLength(3);
    expect(subscribe.mock.calls.filter(([name]) => name === pickerDeferred)).toHaveLength(1);
    expect(document.querySelector(".waiting")?.textContent).toContain("2 件");
    subscriptions.get(pickerDeferred)!([link.id, 3]);
    expect(document.querySelector(".waiting")?.textContent).toContain("3 件");
    request.mockClear();
    subscriptions.get(queueChanged)!(undefined);
    expect(request).toHaveBeenCalledExactlyOnceWith("picker_state");
  });
});
