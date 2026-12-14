import { invoke } from "@tauri-apps/api/core";
import type { EventCallback } from "@tauri-apps/api/event";
import { listenPickerEvent } from "./picker-events";
import { getCurrentWindow } from "@tauri-apps/api/window";
import "./style.css";

interface Browser {
  id: string;
  name: string;
}

interface Picker {
  id: number;
  url: string;
  browsers: Browser[];
  waiting: number;
}

interface ListScrollCorrection {
  originalScroll: number;
  correctedScroll: number;
  originalHeight: number;
  pendingViewportHeights: Set<number>;
}

interface FitOutcome {
  expandedViewportHeight?: number | null;
  retryPosition: boolean;
}

const isWindows = navigator.userAgent.includes("Windows");
const app = document.querySelector<HTMLElement>("#app")!;
const pickerWindow = getCurrentWindow();
const windowLabel = pickerWindow.label;
const isMainWindow = windowLabel === "main";
let current: Picker | null = null;
let requestNumber = 0;
let refreshTimeout: number | undefined;
let refreshInFlight: Promise<void> | undefined;
let refreshPaused = false;
let pickerCloseInFlight: Promise<void> | undefined;
let pendingListGrowthId: number | undefined;
let pendingStatusGrowth: object | undefined;
let listScrollCorrection: ListScrollCorrection | undefined;
let growthScrollObserver: ResizeObserver | undefined;
let checkListScrollCorrection: (() => void) | undefined;
let launchingLinkId: number | undefined;
let launchScrollTracking: {
  id: number;
  sample: (list: HTMLUListElement) => void;
  observe: (list?: HTMLUListElement) => void;
} | undefined;
const pickerFocusOrigins = new WeakMap<Element, Element>();
let restoringPickerFocus = false;
let statusMessage = "";
let closingLinkId: number | undefined;
let cancelingLinkId: number | undefined;
let deferredDuringRefresh: Map<number, number> | undefined;
let listenersReady = false;
let initializing = false;
let initializationTimeout: number | undefined;
let waitingForPickerVisibility = false;
let pickerEffects: {
  fit: ReturnType<typeof retryable>;
  grow: ReturnType<typeof retryable>;
  icons?: ReturnType<typeof retryable>;
} | undefined;

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  content = "",
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = content;
  return node;
}

function button(label: string, className: string, action: () => void) {
  const node = element("button", className, label);
  node.type = "button";
  node.addEventListener("click", action);
  return node;
}

function pausePickerRefresh() {
  refreshPaused = true;
  ++requestNumber;
  window.clearTimeout(refreshTimeout);
}

function showLoadError(
  message: string,
  retry: () => Promise<void>,
  { pauseRefreshOnClose = false, offerSettings = false } = {},
) {
  clearListScrollCorrection();
  pickerEffects = undefined;
  app.classList.remove("picker");
  const error = element("p", "instructions", message);
  error.setAttribute("role", "alert");
  const reload = button("再読み込み", "primary", () => {
    if (pauseRefreshOnClose) refreshPaused = false;
    reload.disabled = true;
    void retry().finally(() => {
      reload.disabled = false;
    });
  });
  const close = button("閉じる", "secondary close-load-error", () => {
    if (pauseRefreshOnClose) pausePickerRefresh();
    const dismissedRequest = requestNumber;
    const closing = invoke<void>("close_picker_error").catch(() => {
      if (pauseRefreshOnClose && refreshPaused && requestNumber === dismissedRequest) {
        refreshPaused = false;
        void retry();
      }
    }).finally(() => {
      if (pickerCloseInFlight === closing) pickerCloseInFlight = undefined;
    });
    pickerCloseInFlight = closing;
  });
  const actions = element("div", "actions");
  actions.append(reload, close);
  if (offerSettings) {
    const { settings, status, restoreFocus } = settingsControls("secondary");
    actions.append(settings);
    app.replaceChildren(error, actions, status);
    if (restoreFocus) settings.focus({ preventScroll: true });
  } else {
    app.replaceChildren(error, actions);
  }
}

function retryPickerEffects() {
  pickerEffects?.fit.retry();
  pickerEffects?.grow.retry();
  pickerEffects?.icons?.retry();
}

function refresh(retryDelay?: number): Promise<void> {
  if (refreshPaused) return Promise.resolve();
  const pending = fetchPicker(retryDelay).finally(() => {
    if (refreshInFlight === pending) refreshInFlight = undefined;
  });
  refreshInFlight = pending;
  return pending;
}

async function fetchPicker(retryDelay?: number) {
  window.clearTimeout(refreshTimeout);
  const request = ++requestNumber;
  const notifications = new Map<number, number>();
  deferredDuringRefresh = notifications;
  try {
    const view = await invoke<Picker | null>("picker_state").catch((error) => {
      if (request !== requestNumber) throw error;
      return invoke<Picker | null>("picker_state");
    });
    if (request !== requestNumber) return;
    if (view) {
      view.waiting = Math.max(view.waiting, notifications.get(view.id) ?? 0);
    }
    const previous = current;
    if (view && previous && previous.id === view.id && previous.url === view.url &&
      previous.browsers.length === view.browsers.length &&
      view.browsers.every((browser, index) => browser.id === previous.browsers[index].id &&
        browser.name === previous.browsers[index].name)) {
      updateWaiting([view.id, view.waiting]);
      retryPickerEffects();
      return;
    }
    if (view?.id !== closingLinkId) closingLinkId = undefined;
    if (view?.id !== current?.id) {
      statusMessage = "";
      pendingStatusGrowth = undefined;
    }
    current = view;
    if (pendingListGrowthId !== view?.id) pendingListGrowthId = undefined;
    if (view && previous && view.id === previous.id && view.url === previous.url) {
      if (view.browsers.length > previous.browsers.length) pendingListGrowthId = view.id;
      render(true);
    } else {
      render();
    }
  } catch {
    if (request !== requestNumber) return;
    const delay = retryDelay ?? 250;
    refreshTimeout = window.setTimeout(() => {
      if (request === requestNumber) void refresh(Math.min(delay * 2, 4000));
    }, delay);
    if (current && current.id !== closingLinkId) {
      if (retryDelay === undefined && current.id !== cancelingLinkId) retryPickerEffects();
      return;
    }
    current = null;
    statusMessage = "";
    pendingStatusGrowth = undefined;
    const message = "選択画面を読み込めませんでした。";
    if (app.querySelector('[role="alert"]')?.textContent !== message) {
      showLoadError(message, refresh, { pauseRefreshOnClose: true });
    }
  } finally {
    if (deferredDuringRefresh === notifications) deferredDuringRefresh = undefined;
  }
}

function isDismissing(id: number) {
  return id === closingLinkId || id === cancelingLinkId;
}

function browserChoicesDisabled(id: number) {
  return id === launchingLinkId || isDismissing(id);
}

function updatePickerActions(id: number) {
  const disabled = browserChoicesDisabled(id);
  app.querySelectorAll<HTMLButtonElement>(".browser").forEach((button) => {
    button.disabled = disabled;
  });
  const copy = app.querySelector<HTMLButtonElement>(".copy-link");
  if (copy) copy.disabled = isDismissing(id);
}

async function processLink(command: "open_browser" | "cancel_link", browser?: Browser) {
  if (!current || isDismissing(current.id) || (current.id === launchingLinkId && command === "open_browser")) return;
  const { id } = current;
  const focused = document.activeElement;
  const focusAtLaunch = focused && (pickerFocusOrigins.get(focused) ?? focused);
  const interactions = new AbortController();
  let movedFocus = false;
  let leftLaunchFocus = false;
  const readListScroll = (list: HTMLUListElement) => {
    const contentHeight = list.scrollHeight;
    return {
      top: list.scrollTop,
      bottom: Math.max(0, contentHeight - list.clientHeight),
      contentHeight,
      bounds: list.getBoundingClientRect(),
    };
  };
  let listScroll: ReturnType<typeof readListScroll> | undefined;
  let manualScrollOffset = 0;
  let lowestManualOffset = 0;
  let highestManualOffset = 0;
  const keptListScroll = (list: HTMLUListElement) => {
    if (!listScroll) return false;
    const previous = listScroll;
    const next = readListScroll(list);
    listScroll = next;
    const movement = next.top - previous.top;
    if (movement === 0) return true;

    // A resize can clamp the offset or keep the list pinned to its end,
    // even if the integer scroll range did not change.
    const heightChange = next.bounds.height - previous.bounds.height;
    const scrollRangeChanged = next.bottom !== previous.bottom || heightChange !== 0;
    const layoutChanged = scrollRangeChanged ||
      next.bounds.top !== previous.bounds.top ||
      next.bounds.width !== previous.bounds.width;
    const clampedTop = Math.min(previous.top, next.bottom);
    // The fractional end can be above the difference of the two rounded
    // heights. A taller list can clamp between two such end offsets.
    const clampedAboveRoundedEnd = heightChange > 0 && movement < 0 &&
      previous.top >= previous.bottom && previous.top - previous.bottom < 2 &&
      next.top >= next.bottom && next.top - next.bottom < 2;
    const clamped = Math.abs(next.top - clampedTop) < 1 || clampedAboveRoundedEnd;
    // Rounded end offsets can differ from the real end by one pixel. Use
    // that tolerance for anchoring only when the vertical range can change.
    const keptBottom = scrollRangeChanged &&
      Math.abs(previous.top - previous.bottom) <= 1 &&
      Math.abs(next.top - next.bottom) <= 1;
    // Near the end, rounded offsets alone can hide a wheel movement. A
    // vertical resize can only move the end by the change in content minus
    // the change in viewport height, allowing for scroll offset rounding.
    const contentHeightChange = next.contentHeight - previous.contentHeight;
    const rangeMovement = contentHeightChange - heightChange;
    // When rows change, subtracting two rounded scrollHeights can add up to
    // another pixel of error to the measured change in scroll range.
    const roundingTolerance = contentHeightChange === 0 ? 1 : 2;
    const withinResizeMovement = heightChange === 0 ||
      (movement > Math.min(0, rangeMovement) - roundingTolerance &&
        movement < Math.max(0, rangeMovement) + roundingTolerance);
    if (!layoutChanged || !withinResizeMovement || (!clamped && !keptBottom)) {
      manualScrollOffset += movement;
      lowestManualOffset = Math.min(lowestManualOffset, manualScrollOffset);
      highestManualOffset = Math.max(highestManualOffset, manualScrollOffset);
    }
    return highestManualOffset - lowestManualOffset < 1;
  };
  let scrolledList = false;
  let listResizeObserver: ResizeObserver | undefined;
  const trackListScroll = (list: HTMLUListElement) => {
    if (!scrolledList && !keptListScroll(list)) scrolledList = true;
  };
  const observeLaunchList = (list?: HTMLUListElement) => {
    listResizeObserver?.disconnect();
    listScroll = list && readListScroll(list);
    if (list && command === "open_browser" && typeof ResizeObserver !== "undefined") {
      // Native scrollbars may not dispatch input events to the document.
      listResizeObserver = new ResizeObserver(() => {
        if (list.isConnected) trackListScroll(list);
      });
      listResizeObserver.observe(list);
    }
  };
  let failed = false;
  if (command === "open_browser") {
    launchingLinkId = id;
    launchScrollTracking = { id, sample: trackListScroll, observe: observeLaunchList };
    setStatus("");
    const options = { signal: interactions.signal, passive: true };
    document.addEventListener("focusout", (event) => {
      const target = event.target;
      if (!restoringPickerFocus && document.hasFocus() && target instanceof Element &&
        (pickerFocusOrigins.get(target) ?? target) === focusAtLaunch) leftLaunchFocus = true;
    }, options);
    document.addEventListener("focusin", (event) => {
      const target = event.target;
      if (!restoringPickerFocus && target instanceof Element && target !== document.body &&
        (leftLaunchFocus || (pickerFocusOrigins.get(target) ?? target) !== focusAtLaunch)) movedFocus = true;
    }, options);
    app.addEventListener("scroll", (event) => {
      const list = event.target;
      if (list instanceof HTMLUListElement && list.matches(".browsers")) trackListScroll(list);
    }, { ...options, capture: true });
    // Measure any pending layout change before the browser applies user input.
    // A gesture that does not actually scroll still leaves the retry eligible.
    for (const eventName of ["wheel", "touchmove", "pointerdown", "keydown"]) {
      app.addEventListener(eventName, (event) => {
        const target = event.target;
        const list = target instanceof Element && target.closest<HTMLUListElement>(".browsers");
        if (list) trackListScroll(list);
      }, { ...options, capture: true });
    }
  } else {
    cancelingLinkId = id;
  }
  updatePickerActions(id);
  observeLaunchList(app.querySelector<HTMLUListElement>(".browsers") ?? undefined);
  try {
    await invoke(command, { id, browserId: browser?.id });
    if (current?.id === id) closingLinkId = id;
  } catch (error) {
    failed = true;
    if (current?.id === id) statusMessage = String(error);
  } finally {
    interactions.abort();
    listResizeObserver?.disconnect();
    if (command === "open_browser" && launchingLinkId === id) {
      launchingLinkId = undefined;
      launchScrollTracking = undefined;
    }
    if (command === "cancel_link" && cancelingLinkId === id) cancelingLinkId = undefined;
    if (current?.id === id) {
      const list = app.querySelector<HTMLUListElement>(".browsers");
      const keptScroll = !scrolledList && list && keptListScroll(list);
      updatePickerActions(id);
      updatePickerMessage(".status", statusText());
      const active = document.activeElement;
      if (failed && command === "open_browser" && browser && keptScroll && !movedFocus && active &&
        (active === document.body || (pickerFocusOrigins.get(active) ?? active) === focusAtLaunch)) {
        const choices = list.querySelectorAll<HTMLButtonElement>(".browser:enabled");
        Array.from(choices).find((choice) => choice.dataset.browserId === browser.id)?.focus();
      }
    }
  }
}

async function copyLink(id: number) {
  if (current?.id !== id || isDismissing(id)) return;
  try {
    await invoke("copy_link", { id });
    if (current?.id === id) setStatus("リンクをコピーしました。");
  } catch (error) {
    if (current?.id === id) setStatus(String(error));
  }
}

function statusText() {
  if (!current || current.id !== launchingLinkId) return statusMessage;
  const progress = "ブラウザを起動しています。画面を閉じた後も起動が続く場合があります。";
  return statusMessage ? `${progress} ${statusMessage}` : progress;
}

function setStatus(message: string) {
  statusMessage = message;
  updatePickerMessage(".status", statusText());
}

function updatePickerMessage(selector: string, message: string) {
  const element = app.querySelector(selector);
  if (!element || element.textContent === message) return;
  element.textContent = message;
  if (current && pickerEffects) {
    pendingStatusGrowth = {};
    pickerEffects.grow.run();
  }
}

function waitingMessage(waiting: number) {
  return waiting > 0 ? `追加の画面を開けなかったリンク ${waiting} 件を、この画面で順番に表示します。` : "";
}

function settingsControls(appearance: "primary" | "secondary") {
  const previous = app.querySelector<HTMLButtonElement>(".open-settings");
  const previousStatus = previous && app.querySelector<HTMLElement>(".status");
  if (previous && previousStatus) {
    const restoreFocus = document.activeElement === previous;
    previous.className = `${appearance} open-settings`;
    return { settings: previous, status: previousStatus, restoreFocus };
  }
  const status = element("p", "status");
  status.setAttribute("role", "status");
  let attempt = 0;
  const settings = button("システム設定を開く", `${appearance} open-settings`, () => {
    const request = ++attempt;
    status.textContent = "";
    void invoke("open_settings").catch((error) => {
      if (request === attempt && status.isConnected) status.textContent = String(error);
    });
  });
  return { settings, status, restoreFocus: false };
}

function heading(title: string, description: string, isLink = false) {
  const header = element("header", "heading");
  const mark = element("span", "mark", "↗");
  mark.setAttribute("aria-hidden", "true");
  const text = element("div", "heading-text");
  const subtitle = element("p", "subtitle", description);
  if (isLink) {
    subtitle.classList.add("link-url");
    subtitle.tabIndex = 0;
    subtitle.setAttribute("role", "region");
    subtitle.setAttribute("aria-label", "開くリンク");
  }
  text.append(element("h1", "", title), subtitle);
  header.append(mark, text);
  return header;
}

function retryable(action: () => Promise<unknown>, isCurrent: () => boolean) {
  let attempt = 0;
  let failed = false;
  let running = false;
  let retryRequested = false;
  function run() {
    if (!isCurrent()) return;
    const request = ++attempt;
    failed = false;
    running = true;
    retryRequested = false;
    void action().then(() => {
      if (request === attempt) running = false;
    }, () => {
      if (request !== attempt) return;
      running = false;
      failed = true;
      if (retryRequested) run();
    });
  }
  return {
    run,
    retry: () => {
      if (failed) run();
      else if (running) retryRequested = true;
    },
  };
}

async function fitPicker(list?: HTMLUListElement, growOnly?: true, id = current?.id, growIfPresented = false) {
  if (id !== current?.id) return;
  // A scrollable list's hidden rows do not contribute to the main element's height.
  const contentHeight = list
    ? app.scrollHeight + list.scrollHeight - list.clientHeight
    : current ? app.scrollHeight : null;
  const { expandedViewportHeight, retryPosition } = await invoke<FitOutcome>("fit_picker", {
    contentHeight,
    viewportHeight: window.innerHeight,
    id,
    ...(growOnly && { growOnly }),
    ...(growIfPresented && { growIfPresented }),
  }) ?? {};
  if (expandedViewportHeight != null && current?.id === id && listScrollCorrection) {
    listScrollCorrection.pendingViewportHeights.add(expandedViewportHeight);
    checkListScrollCorrection?.();
  }
  if (retryPosition) throw new Error("Picker positioning needs to be retried");
}

function browserListViewport(list: HTMLElement) {
  const top = list.getBoundingClientRect().top + list.clientTop;
  return { top, bottom: top + list.clientHeight };
}

function clearListScrollCorrection() {
  growthScrollObserver?.disconnect();
  growthScrollObserver = undefined;
  listScrollCorrection = undefined;
  if (checkListScrollCorrection) window.removeEventListener("resize", checkListScrollCorrection);
  checkListScrollCorrection = undefined;
}

function clampListScroll(list: HTMLElement, scroll: number) {
  return Math.min(scroll, Math.max(0, list.scrollHeight - list.clientHeight));
}

function listStillAtCorrectedScroll(list: HTMLElement, correction: ListScrollCorrection) {
  // A taller viewport can clamp scrollTop before ResizeObserver runs.
  return Math.abs(list.scrollTop - clampListScroll(list, correction.correctedScroll)) < 1;
}

function observeListScrollCorrection(
  list: HTMLUListElement,
  choice: HTMLElement,
  correction: ListScrollCorrection,
) {
  listScrollCorrection = correction;
  function cancelCorrection() {
    if (listScrollCorrection === correction) clearListScrollCorrection();
  }
  function restore() {
    if (listScrollCorrection !== correction) return;
    if (document.activeElement !== choice || !listStillAtCorrectedScroll(list, correction)) {
      cancelCorrection();
      return;
    }
    const viewportHeight = window.innerHeight;
    let matchedResize = false;
    // Replies can arrive out of order. Consume each reached height once and
    // keep larger resizes pending while intermediate heights are laid out.
    for (const height of correction.pendingViewportHeights) {
      if (height <= viewportHeight + 1) {
        correction.pendingViewportHeights.delete(height);
        if (height >= viewportHeight - 1) matchedResize = true;
      }
    }
    if (matchedResize && list.clientHeight > correction.originalHeight) {
      const { top, bottom } = browserListViewport(list);
      const bounds = choice.getBoundingClientRect();
      const originalScroll = clampListScroll(list, correction.originalScroll);
      const offset = list.scrollTop - originalScroll;
      if (bounds.bottom + offset > top && bounds.top + offset < bottom) {
        cancelCorrection();
        list.scrollTop = originalScroll;
      }
    }
  }

  choice.addEventListener("blur", (event) => {
    // Losing window activation can emit blur without changing the focused control.
    if (event.relatedTarget) cancelCorrection();
  });
  list.addEventListener("wheel", cancelCorrection, { once: true, passive: true });
  list.addEventListener("touchmove", cancelCorrection, { once: true, passive: true });
  list.addEventListener("scroll", () => {
    if (!listStillAtCorrectedScroll(list, correction)) cancelCorrection();
  }, { passive: true });
  checkListScrollCorrection = restore;
  window.addEventListener("resize", restore);
  restore();
  if (listScrollCorrection === correction && typeof ResizeObserver !== "undefined") {
    growthScrollObserver = new ResizeObserver(restore);
    growthScrollObserver.observe(list);
  }
}

function render(preserveInteraction = false) {
  const focused = preserveInteraction ? document.activeElement : null;
  const urlScroll = preserveInteraction ? app.querySelector(".link-url")?.scrollTop : undefined;
  const previousList = preserveInteraction ? app.querySelector<HTMLUListElement>(".browsers") : null;
  const listScroll = previousList?.scrollTop;
  const previousCorrection = previousList?.contains(focused) && listScrollCorrection &&
    listStillAtCorrectedScroll(previousList, listScrollCorrection) ? listScrollCorrection : undefined;
  clearListScrollCorrection();
  let focusedBrowserWasVisible = false;
  if (focused && previousList?.contains(focused) && previousList.clientHeight > 0) {
    const { top, bottom } = browserListViewport(previousList);
    const choice = focused.getBoundingClientRect();
    focusedBrowserWasVisible = choice.bottom > top && choice.top < bottom;
  }
  pickerEffects = undefined;
  const wasPicker = app.classList.contains("picker");
  app.classList.toggle("picker", current !== null);
  const status = element("p", "status");
  status.setAttribute("role", "status");
  if (!current) {
    if (!isMainWindow) {
      status.textContent = "リンクを読み込めませんでした。";
      app.replaceChildren(status);
      return;
    }
    const { settings, status: settingsStatus, restoreFocus } = settingsControls("primary");
    app.replaceChildren(
      heading("Link Selector", "リンクを開くブラウザを、その都度選べます。"),
      element("p", "instructions", isWindows
        ? "設定の「アプリ」→「既定のアプリ」で Link Selector を選び、HTTP と HTTPS の関連付けを設定してください。"
        : "システム設定の「デスクトップとDock」で、デフォルトのWebブラウザに Link Selector を選んでください。"),
      settings,
      settingsStatus,
    );
    if (restoreFocus) settings.focus({ preventScroll: true });
    if (wasPicker) void fitPicker().catch(() => {});
    return;
  }

  const { id, url, browsers } = current;
  const growIfPresented = pendingListGrowthId === id;
  status.textContent = statusText();
  const list = element("ul", "browsers");
  list.setAttribute("aria-label", "インストール済みブラウザ");
  const icons = new Map<string, HTMLElement>();
  let focusTarget: HTMLElement | undefined;
  for (const [index, browser] of browsers.entries()) {
    const row = element("li", "");
    const choice = button("", "browser", () => void processLink("open_browser", browser));
    choice.disabled = browserChoicesDisabled(id);
    choice.dataset.browserId = browser.id;
    if (focused instanceof HTMLElement && focused.dataset.browserId === browser.id) {
      focusTarget = choice;
    }
    const icon = element("span", "browser-icon", "↗");
    icon.setAttribute("aria-hidden", "true");
    icons.set(browser.id, icon);
    choice.append(icon, element("span", "browser-name", browser.name));
    if (index < 9) {
      const shortcut = element("kbd", "", String(index + 1));
      shortcut.setAttribute("aria-hidden", "true");
      choice.setAttribute("aria-keyshortcuts", String(index + 1));
      choice.append(shortcut);
    }
    row.append(choice);
    list.append(row);
  }
  const footer = element("footer", "actions");
  const copy = button("リンクをコピー", "secondary copy-link", () => void copyLink(id));
  copy.disabled = isDismissing(id);
  const cancel = button("キャンセル", "secondary cancel-link", () => void processLink("cancel_link"));
  footer.append(copy, cancel);
  const header = heading("ブラウザを選択", url, true);
  const urlRegion = header.querySelector<HTMLElement>(".link-url")!;
  if (focused?.matches(".link-url")) focusTarget = urlRegion;
  else if (focused?.matches(".copy-link")) focusTarget = copy;
  else if (focused?.matches(".cancel-link")) focusTarget = cancel;
  const waiting = element("p", "waiting", waitingMessage(current.waiting));
  waiting.setAttribute("role", "status");
  const tracking = preserveInteraction && launchScrollTracking?.id === id ? launchScrollTracking : undefined;
  if (previousList) tracking?.sample(previousList);
  restoringPickerFocus = focused !== null && focusTarget !== undefined;
  app.replaceChildren(
    header,
    browsers.length ? list : element("p", "instructions", "このリンクを開けるブラウザが見つかりませんでした。"),
    waiting,
    status,
    footer,
  );
  if (focused && focusTarget) {
    pickerFocusOrigins.set(focusTarget, pickerFocusOrigins.get(focused) ?? focused);
    focusTarget.focus({ preventScroll: true });
  }
  restoringPickerFocus = false;
  if (urlScroll !== undefined) urlRegion.scrollTop = urlScroll;
  if (listScroll !== undefined) list.scrollTop = listScroll;
  const restoredScroll = list.scrollTop;
  if (focusedBrowserWasVisible && focusTarget && document.activeElement === focusTarget && list.clientHeight > 0) {
    const { top, bottom } = browserListViewport(list);
    const choice = focusTarget.getBoundingClientRect();
    // Scroll the browser list only, leaving the URL scroll and page position alone.
    if (choice.bottom <= top) {
      list.scrollTop += choice.top - top;
    } else if (choice.top >= bottom) {
      list.scrollTop += Math.min(choice.bottom, choice.top + list.clientHeight) - bottom;
    }
  }
  const correctedScroll = list.scrollTop;
  if (focusTarget && document.activeElement === focusTarget &&
    (previousCorrection || (growIfPresented && correctedScroll !== restoredScroll))) {
    observeListScrollCorrection(list, focusTarget, {
      originalScroll: previousCorrection?.originalScroll ?? restoredScroll,
      correctedScroll,
      originalHeight: previousCorrection?.originalHeight ?? list.clientHeight,
      pendingViewportHeights: previousCorrection?.pendingViewportHeights ?? new Set(),
    });
  }
  if (isMainWindow) acknowledgePicker(id);
  const isCurrent = () => header.parentElement === app;
  const browserList = browsers.length ? list : undefined;
  // Measure the new list after restoring its scroll position and before a
  // subsequent user scroll can be coalesced with the redraw's scroll event.
  tracking?.observe(browserList);
  const effects = {
    fit: retryable(async () => {
      await fitPicker(browserList, undefined, id, growIfPresented);
      if (!isCurrent()) return;
      if (growIfPresented) pendingListGrowthId = undefined;
    }, isCurrent),
    grow: retryable(async () => {
      const request = pendingStatusGrowth;
      await fitPicker(browserList, true, id);
      if (isCurrent() && pendingStatusGrowth === request) pendingStatusGrowth = undefined;
    }, isCurrent),
    icons: !isWindows && icons.size ? retryable(() => loadIcons(id, icons), isCurrent) : undefined,
  };
  pickerEffects = effects;
  effects.fit.run();
  if (pendingStatusGrowth) effects.grow.run();
  if (effects.icons) {
    // Allow a paint with the browser names and buttons before decoding icons.
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (pickerEffects === effects) effects.icons?.run();
    }));
  }
}

function acknowledgePicker(id: number, delay = 250) {
  if (current?.id !== id) return;
  void invoke("picker_rendered", { id }).catch(() => {
    window.setTimeout(() => acknowledgePicker(id, Math.min(delay * 2, 4000)), delay);
  });
}

async function loadIcons(id: number, placeholders: Map<string, HTMLElement>) {
  if (current?.id !== id) return;
  const icons = await invoke<Record<string, string>>("picker_icons", { id });
  for (const [browserId, source] of Object.entries(icons)) {
    const placeholder = placeholders.get(browserId);
    if (!placeholder?.isConnected) continue;
    const icon = element("img", "browser-icon");
    icon.src = source;
    icon.alt = "";
    placeholder.replaceWith(icon);
    placeholders.delete(browserId);
  }
  if (current?.id === id && placeholders.size) throw new Error("Some browser icons are unavailable");
}

window.addEventListener("keydown", (event) => {
  if (event.repeat || event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
  if (!current) {
    if (event.key === "Escape") app.querySelector<HTMLButtonElement>(".close-load-error")?.click();
    return;
  }
  if (event.key === "Escape") {
    event.preventDefault();
    void processLink("cancel_link");
  } else if (/^[1-9]$/.test(event.key)) {
    const browser = current.browsers[Number(event.key) - 1];
    if (browser) {
      event.preventDefault();
      void processLink("open_browser", browser);
    }
  }
});

function subscribeOnce<T>(event: string, handler: EventCallback<T>, onSubscribed?: () => void, label?: string) {
  let subscription: Promise<unknown> | undefined;
  const subscribe = () => listenPickerEvent(event, handler, label);
  return () => subscription ??= subscribe()
    .catch(subscribe)
    .catch((error) => {
      subscription = undefined;
      throw error;
    })
    .then(onSubscribed);
}

const subscribeToPickerChanges = subscribeOnce<number | null | "hidden">("picker-changed", ({ payload: finishedId }) => {
  if (finishedId === "hidden") {
    pausePickerRefresh();
    return;
  }
  refreshPaused = false;
  waitingForPickerVisibility = false;
  if (current && current.id === finishedId) {
    closingLinkId = finishedId;
    updatePickerActions(finishedId);
  }
  if (listenersReady) void refresh();
}, undefined, windowLabel);
type Waiting = [id: number, count: number];

function updateWaiting([id, count]: Waiting) {
  if (deferredDuringRefresh) {
    deferredDuringRefresh.set(id, Math.max(count, deferredDuringRefresh.get(id) ?? 0));
  }
  if (current?.id !== id) return;
  current.waiting = Math.max(current.waiting, count);
  updatePickerMessage(".waiting", waitingMessage(current.waiting));
}

function reconcileWaiting(delay = 250) {
  void invoke<Waiting | null>("picker_waiting").then((waiting) => {
    if (waiting) updateWaiting(waiting);
  }).catch(() => {
    window.setTimeout(() => reconcileWaiting(Math.min(delay * 2, 4000)), delay);
  });
}

const subscribeToDeferred = subscribeOnce<Waiting>("picker-deferred", ({ payload }) => {
  updateWaiting(payload);
}, () => {
  // If the first snapshot already started, reconcile links queued before registration.
  if (listenersReady) reconcileWaiting();
});

function recoverDeferredSubscription(delay = 250) {
  void subscribeToDeferred().catch(() => {
    window.setTimeout(() => recoverDeferredSubscription(Math.min(delay * 2, 4000)), delay);
  });
}

function showPickerInitializationError() {
  if (isMainWindow && !current && !app.querySelector(".close-load-error")) {
    showLoadError("選択画面を初期化できませんでした。", retryPickerInitialization, {
      pauseRefreshOnClose: true,
      offerSettings: true,
    });
  }
}

async function refreshVisiblePicker(request: number, delay = 250) {
  // A reopen event can be missed before registration. Sample visibility after
  // the pending close settles, and ignore the sample if another event intervenes.
  if (pickerCloseInFlight) await pickerCloseInFlight;
  if (request !== requestNumber) return;
  waitingForPickerVisibility = true;
  let visible: boolean;
  try {
    visible = await pickerWindow.isVisible();
  } catch {
    if (request === requestNumber) {
      showPickerInitializationError();
      window.setTimeout(() => void refreshVisiblePicker(request, Math.min(delay * 2, 4000)), delay);
    }
    return;
  }
  if (visible && request === requestNumber) {
    waitingForPickerVisibility = false;
    refreshPaused = false;
    await refresh();
  }
}

function retryPickerInitialization() {
  return listenersReady ? refreshVisiblePicker(++requestNumber) : initializePicker();
}

async function initializePicker(delay = 250) {
  if (listenersReady || initializing) return;
  window.clearTimeout(initializationTimeout);
  initializing = true;
  try {
    await subscribeToPickerChanges();
  } catch {
    showPickerInitializationError();
    initializationTimeout = window.setTimeout(() => {
      void initializePicker(Math.min(delay * 2, 4000));
    }, delay);
    return;
  } finally {
    initializing = false;
  }
  listenersReady = true;
  if (isMainWindow) {
    // The title bar may have hidden the picker before registration completed.
    await refreshVisiblePicker(requestNumber);
  } else {
    await refreshInFlight;
    await (refreshInFlight ?? refresh());
  }
}

if (isMainWindow) {
  render();
  recoverDeferredSubscription();
} else {
  const status = element("p", "status");
  status.setAttribute("role", "status");
  app.append(status);
  void refresh();
}

window.addEventListener("focus", () => {
  if (!listenersReady) void initializePicker();
  else if (waitingForPickerVisibility) void retryPickerInitialization();
});
void initializePicker();
