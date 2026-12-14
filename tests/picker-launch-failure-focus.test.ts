// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listenPickerEvent } from "../src/picker-events";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../src/picker-events", () => ({ listenPickerEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: "main", isVisible: async () => true }) }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.resetModules();
  vi.unstubAllGlobals();
});

it.each(["same choice", "other control", "number shortcut", "shortcut from copy", "shortcut from copy during redraw", "shortcut from copy after reactivation", "shortcut from copy deliberately refocused", "shortcut from copy during inactive redraw", "manual scroll", "fractional scroll", "scroll and return", "wheel without scrolling", "automatic clamp", "resize rounding without scrolling", "resize clamp with same rounded maximum", "bottom anchoring after a rounded clamp", "fractional scroll across width change", "fractional scroll across width change with rounded limit", "fractional scroll across width change with reversal", "wheel away from bottom during width change", "wheel away from bottom during diagonal resize", "wheel away from bottom during diagonal resize with rounded limit change", "automatic clamp during diagonal resize", "automatic clamp after a candidate is removed during resize", "fractional scroll before resize", "clamp before waiting notice", "bottom anchoring after waiting notice", "wheel to new bottom after waiting notice"])("handles a failed launch after %s", async (scenario) => {
  document.body.innerHTML = '<main id="app"></main>';
  let failLaunch!: (error: Error) => void;
  let updateCandidates!: () => void;
  let browserName = "Browser";
  vi.mocked(listenPickerEvent).mockImplementation(async (event, callback) => {
    if (event === "picker-changed") updateCandidates = () => callback({ event, id: 1, payload: null as never });
  });
  vi.mocked(invoke).mockImplementation(async (command) => {
    if (command === "picker_state") return {
      id: 1, url: "https://example.com/", waiting: 0,
      browsers: [{ id: "browser", name: browserName }, { id: "second", name: "Second browser" }],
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
  let notifyListResize: (() => void) | undefined;
  const resizeClamp = scenario === "resize clamp with same rounded maximum";
  const roundedClampThenAnchor = scenario === "bottom anchoring after a rounded clamp";
  const resizeBetweenScrolls = scenario.startsWith("fractional scroll across width change");
  const roundedLimit = scenario.endsWith("with rounded limit");
  const reverseDirection = scenario.endsWith("with reversal");
  const wheelAwayDuringResize = scenario.startsWith("wheel away from bottom");
  const automaticDiagonalClamp = scenario === "automatic clamp during diagonal resize";
  const diagonalResize = scenario.includes("diagonal resize");
  const diagonalLimitChange = scenario.endsWith("rounded limit change");
  const resizeNearBottom = wheelAwayDuringResize || automaticDiagonalClamp;
  const removedCandidateDuringResize = scenario === "automatic clamp after a candidate is removed during resize";
  let listWidth = 360;
  let fractionalHeight = 0;
  if (resizeClamp) {
    listHeight = 116;
    list.scrollTop = 353.142857;
    vi.spyOn(list, "scrollHeight", "get").mockReturnValue(468);
  }
  if (resizeBetweenScrolls) list.scrollTop = roundedLimit ? 301 : reverseDirection ? 299.5 : 300;
  if (roundedClampThenAnchor) {
    listHeight = 174;
    list.scrollTop = 140.8;
    vi.spyOn(list, "scrollHeight", "get").mockReturnValue(315);
  }
  if (removedCandidateDuringResize) {
    listHeight = 189;
    list.scrollTop = 334;
    vi.spyOn(list, "scrollHeight", "get").mockReturnValue(522);
  }
  if (resizeNearBottom) {
    listHeight = 49;
    list.scrollTop = 350;
  }
  if (resizeClamp || resizeBetweenScrolls || roundedClampThenAnchor || resizeNearBottom || removedCandidateDuringResize) {
    vi.spyOn(list, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 0, listWidth, listHeight + fractionalHeight));
  }
  if (scenario === "resize rounding without scrolling" || scenario === "fractional scroll before resize" || resizeClamp || resizeBetweenScrolls || roundedClampThenAnchor) {
    if (!resizeClamp && !resizeBetweenScrolls && !roundedClampThenAnchor) {
      listHeight = scenario === "fractional scroll before resize" ? 100 : 49;
      list.scrollTop = scenario === "fractional scroll before resize" ? 300.8 : 350;
    }
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: () => void) {
        notifyListResize = callback;
      }
      observe() {}
      disconnect() {}
    });
  }
  const waitingNotice = scenario.endsWith("waiting notice");
  if (waitingNotice) {
    let offset = 280;
    vi.spyOn(list, "scrollTop", "get").mockImplementation(() => {
      if (document.querySelector(".status")?.textContent?.includes("起動")) {
        offset = Math.min(offset, 240);
        listHeight = 160;
      }
      return offset;
    });
  }
  const fromCopy = scenario.startsWith("shortcut from copy");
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
  if (scenario === "wheel without scrolling") {
    listHeight = 400;
    list.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 100 }));
  }
  if (scenario === "manual scroll" || scenario === "scroll and return") {
    list.scrollTop = 250;
    list.dispatchEvent(new Event("scroll"));
    if (scenario === "scroll and return") list.scrollTop = 0;
  }
  if (scenario === "fractional scroll") {
    for (let top = 0.5; top <= 10; top += 0.5) {
      list.scrollTop = top;
      list.dispatchEvent(new Event("scroll"));
    }
  }
  if (scenario === "automatic clamp") {
    listHeight = 400;
    list.scrollTop = 0;
    list.dispatchEvent(new Event("scroll"));
  }
  if (scenario === "resize rounding without scrolling") {
    // The measured maximum changes from 351 to 349 and back. The WebView
    // still reports scrollTop=350 throughout and dispatches no scroll event.
    expect(notifyListResize).toBeDefined();
    listHeight = 51;
    notifyListResize?.();
    listHeight = 49;
    notifyListResize?.();
    expect(list.scrollTop).toBe(350);
  }
  if (resizeClamp) {
    expect(notifyListResize).toBeDefined();
    // At 175% scaling the resize can clamp the offset while the integer
    // scrollHeight minus clientHeight still reports 352.
    listWidth = 368;
    list.scrollTop = 352;
    list.dispatchEvent(new Event("scroll"));
    notifyListResize?.();
  }
  if (roundedClampThenAnchor) {
    expect(notifyListResize).toBeDefined();
    fractionalHeight = 0.8;
    list.scrollTop = 140;
    list.dispatchEvent(new Event("scroll"));
    listHeight = 148;
    list.scrollTop = 166.4;
    list.dispatchEvent(new Event("scroll"));
    notifyListResize?.();
  }
  if (resizeBetweenScrolls) {
    expect(notifyListResize).toBeDefined();
    const step = roundedLimit ? 2 / 3 : 0.5;
    for (let input = 0; input < 2; input++) {
      if (input === 1) {
        listWidth += 1;
        notifyListResize?.();
      }
      const movement = reverseDirection ? (input === 0 ? 0.5 : -1) : -step;
      list.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: movement }));
      list.scrollTop += movement;
      list.dispatchEvent(new Event("scroll"));
    }
  }
  if (removedCandidateDuringResize) {
    // At 150%, the rendered viewport grows by one pixel as a row is removed.
    // The rounded range shrinks by 53 pixels, but the true clamp moves by 54.
    listHeight = 190;
    vi.spyOn(list, "scrollHeight", "get").mockReturnValue(470);
    list.scrollTop = 280;
    list.dispatchEvent(new Event("scroll"));
  }
  if (resizeNearBottom) {
    // At 150% scale, a height change can leave scrollTop one pixel beyond
    // the rounded maximum. The next wheel movement and width change can
    // both be visible by the time Chromium dispatches the wheel event.
    listHeight = 51;
    list.dispatchEvent(new Event("scroll"));
    listWidth += 1;
    if (diagonalResize) fractionalHeight = 1 / 3;
    if (diagonalLimitChange) {
      listHeight += 1;
      fractionalHeight = -1 / 3;
    }
    list.scrollTop = automaticDiagonalClamp ? 350 - 2 / 3 : 348;
    if (wheelAwayDuringResize) {
      list.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -2 }));
    }
    list.dispatchEvent(new Event("scroll"));
  }
  if (scenario === "fractional scroll before resize") {
    expect(notifyListResize).toBeDefined();
    // At 125% scaling the real offset may exceed the integer maximum.
    list.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -1.6 }));
    list.scrollTop = 299.2;
    list.dispatchEvent(new Event("scroll"));
    listHeight = 98;
    notifyListResize?.();
  }
  if (waitingNotice) {
    // Progress frees height and clamps the offset. A waiting notice then
    // takes some height back. Chromium can anchor the list to the new end.
    expect(list.scrollTop).toBe(240);
    const offset = vi.spyOn(list, "scrollTop", "get").mockReturnValue(scenario === "bottom anchoring after waiting notice" ? 260 : 240);
    listHeight = 140;
    if (scenario === "wheel to new bottom after waiting notice") {
      list.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 100 }));
      offset.mockReturnValue(260);
    }
    list.dispatchEvent(new Event("scroll"));
  }
  if (scenario === "shortcut from copy after reactivation") {
    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    copy.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    hasFocus.mockReturnValue(true);
    copy.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
  }
  if (scenario === "shortcut from copy deliberately refocused") {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    copy.blur();
    expect(document.activeElement).toBe(document.body);
    copy.focus();
    copy.click();
    expect(vi.mocked(invoke)).toHaveBeenCalledWith("copy_link", { id: 1 });
  }
  if (scenario === "shortcut from copy during redraw" || scenario === "shortcut from copy during inactive redraw") {
    const preventFocusNotification = (event: Event) => event.stopPropagation();
    const inactive = scenario === "shortcut from copy during inactive redraw";
    if (inactive) window.addEventListener("focusin", preventFocusNotification, { capture: true, once: true });
    browserName = "Renamed browser";
    updateCandidates();
    await vi.waitFor(() => expect(choice().textContent).toContain(browserName));
    const replacement = document.querySelector(".copy-link");
    if (inactive) window.removeEventListener("focusin", preventFocusNotification, true);
    expect(replacement).not.toBe(copy);
    expect(document.activeElement).toBe(replacement);
  }
  failLaunch(new Error("temporary browser launch failure"));

  await vi.waitFor(() => expect(choice().disabled).toBe(false));
  if (scenario === "other control" || scenario === "shortcut from copy deliberately refocused") {
    expect(document.activeElement).toBe(copy);
    expect(vi.mocked(invoke).mock.calls.filter(([command]) => command === "open_browser")).toHaveLength(1);
  } else if (scenario === "fractional scroll before resize" || resizeBetweenScrolls) {
    expect(document.activeElement).toBe(document.body);
    expect(list.scrollTop).toBeCloseTo(resizeBetweenScrolls ? (roundedLimit ? 301 - 4 / 3 : 299) : 299.2);
    expect(vi.mocked(invoke).mock.calls.filter(([command]) => command === "open_browser")).toHaveLength(1);
  } else if (wheelAwayDuringResize) {
    expect(document.activeElement).toBe(document.body);
    expect(list.scrollTop).toBe(348);
    expect(vi.mocked(invoke).mock.calls.filter(([command]) => command === "open_browser")).toHaveLength(1);
  } else if (scenario === "wheel to new bottom after waiting notice") {
    expect(document.activeElement).toBe(document.body);
    expect(list.scrollTop).toBe(260);
  } else if (scenario === "manual scroll" || scenario === "fractional scroll" || scenario === "scroll and return") {
    expect(document.activeElement).toBe(document.body);
    expect(list.scrollTop).toBe(scenario === "manual scroll" ? 250 : scenario === "fractional scroll" ? 10 : 0);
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

it.each([
  { manualScroll: false, resizeBeforeReplacement: false },
  { manualScroll: true, resizeBeforeReplacement: false },
  { manualScroll: false, resizeBeforeReplacement: true },
])("tracks scroll on replacement (manual: $manualScroll, resize first: $resizeBeforeReplacement)", async ({
  manualScroll, resizeBeforeReplacement,
}) => {
  document.body.innerHTML = '<main id="app"></main>';
  const browsers = ["first", "second", "removed"].map((id) => ({ id, name: id }));
  let removed = false;
  let resized = false;
  let refresh!: () => void;
  let failLaunch!: (error: Error) => void;
  vi.mocked(listenPickerEvent).mockImplementation(async (event, handler) => {
    if (event === "picker-changed") refresh = () => handler({ event, id: 1, payload: null as never });
  });
  vi.mocked(invoke).mockImplementation(async (command) => {
    if (command === "picker_state") {
      return { id: 1, url: "https://example.com/", waiting: 0, browsers: removed ? browsers.slice(0, -1) : browsers } as never;
    }
    if (command === "open_browser") return new Promise((_, reject) => { failLaunch = reject; });
    return {} as never;
  });
  const scrollTop = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop")!;
  const isShortenedList = (node: Element) => node.matches(".browsers") && node.children.length === 2;
  vi.spyOn(Element.prototype, "scrollTop", "set").mockImplementation(function (this: Element, value) {
    scrollTop.set!.call(this, isShortenedList(this) ? Math.min(value, 280 + 2 / 3) : value);
  });
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function (this: Element) {
    return isShortenedList(this) ? 470 : 522;
  });
  vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(function (this: Element) {
    return isShortenedList(this) ? 190 : resizeBeforeReplacement ? (resized ? 155 : 154) : 189;
  });
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const originalHeight = resizeBeforeReplacement ? 153.5625 + Number(resized) : 189 + 1 / 6;
    return new DOMRect(0, 0, 460, isShortenedList(this) ? 189.5 : originalHeight);
  });

  await import("../src/main");
  const list = () => document.querySelector<HTMLUListElement>(".browsers")!;
  await vi.waitFor(() => expect(list()).not.toBeNull());
  list().scrollTop = (resizeBeforeReplacement ? 369 : 333) + 1 / 3;
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "2" }));
  expect(failLaunch).toBeDefined();

  if (resizeBeforeReplacement) {
    // Chromium clamps before the redraw, one pixel above the rounded limit.
    resized = true;
    list().scrollTop = 368;
  }
  removed = true;
  refresh();
  await vi.waitFor(() => expect(list().children).toHaveLength(2));
  expect(list().scrollTop).toBeCloseTo(280 + 2 / 3);
  if (manualScroll) list().scrollTop -= 4 / 3;
  list().dispatchEvent(new Event("scroll"));
  failLaunch(new Error("temporary browser launch failure"));

  const second = document.querySelector<HTMLButtonElement>('[data-browser-id="second"]')!;
  await vi.waitFor(() => expect(second.disabled).toBe(false));
  expect(document.activeElement).toBe(manualScroll ? document.body : second);
  expect(list().scrollTop).toBeCloseTo(manualScroll ? 279 + 1 / 3 : 280 + 2 / 3);
});
