const STORAGE_KEY = "brno_commute_v1";

let state = loadState();
let stopsCache = [];
let latestDepartures = [];
let lastFetchAt = 0;
let isRefreshing = false;
let undoRule = null;
let undoTimer = null;
let openSheetElement = null;
let previouslyFocused = null;

const $ = (id) => document.getElementById(id);
const tabList = $("tabList");
const departureList = $("departureList");
const refreshButton = $("refreshButton");
const updatedStatus = $("updatedStatus");
const offlineBanner = $("offlineBanner");

function createId(prefix) {
  if (window.crypto?.randomUUID) return `${prefix}_${window.crypto.randomUUID()}`;
  return `${prefix}_${Date.now()}_${Math.random().toString(16).slice(2)}`;
}

function loadState() {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY));
    if (parsed && Array.isArray(parsed.tabs) && parsed.tabs.length) {
      parsed.tabs = parsed.tabs.map((tab) => ({
        id: String(tab.id),
        name: String(tab.id === "tab_1" && tab.name === "Commute" ? "Cesta do práce" : tab.name || "Záložka"),
        rules: Array.isArray(tab.rules) ? tab.rules.map((rule) => ({
          id: String(rule.id || createId("rule")),
          stopName: String(rule.stopName || ""),
          line: String(rule.line || ""),
          headsign: String(rule.headsign || ""),
        })) : [],
      }));
      parsed.windowMinutes = Math.max(1, Math.min(180, Number(parsed.windowMinutes) || 30));
      parsed.theme = ["auto", "light", "dark"].includes(parsed.theme) ? parsed.theme : "auto";
      if (!parsed.tabs.some((tab) => tab.id === parsed.activeTabId)) parsed.activeTabId = parsed.tabs[0].id;
      return parsed;
    }
  } catch (error) {
    console.warn("Could not read local state", error);
  }
  return {
    activeTabId: "tab_1",
    windowMinutes: 30,
    theme: "auto",
    tabs: [{ id: "tab_1", name: "Cesta do práce", rules: [] }],
  };
}

function saveState() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
}

function activeTab() {
  return state.tabs.find((tab) => tab.id === state.activeTabId) || state.tabs[0];
}

function normalizeText(value) {
  return String(value).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLocaleLowerCase("cs");
}

function compareLines(first, second) {
  return String(first.line).localeCompare(String(second.line), "cs", { numeric: true }) ||
    String(first.headsign).localeCompare(String(second.headsign), "cs") ||
    String(first.stopName).localeCompare(String(second.stopName), "cs");
}

function escapeHtml(value) {
  const element = document.createElement("div");
  element.textContent = String(value);
  return element.innerHTML;
}

function effectiveTheme() {
  if (state.theme !== "auto") return state.theme;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function updateThemeColor() {
  const themeColor = effectiveTheme() === "dark" ? "#0B0F14" : "#F9FAFB";
  let meta = document.querySelector('meta[name="theme-color"]');
  if (!meta) {
    meta = document.createElement("meta");
    meta.name = "theme-color";
    document.head.appendChild(meta);
  }
  meta.content = themeColor;
}

function applyTheme() {
  if (state.theme === "auto") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = state.theme;
  document.querySelectorAll("#themeOptions button").forEach((button) => {
    button.classList.toggle("active", button.dataset.theme === state.theme);
  });
  updateThemeColor();
}

window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
  if (state.theme === "auto") applyTheme();
});

function renderTabs() {
  tabList.replaceChildren();
  state.tabs.forEach((tab) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `tab${tab.id === state.activeTabId ? " active" : ""}`;
    const label = document.createElement("span");
    label.className = "tab-label";
    label.textContent = tab.name;
    button.appendChild(label);
    button.addEventListener("click", () => {
      if (tab.id === state.activeTabId) openActiveTabSheet();
      else {
        state.activeTabId = tab.id;
        saveState();
        renderTabs();
        refresh();
      }
    });
    let pressTimer;
    button.addEventListener("pointerdown", () => {
      pressTimer = setTimeout(() => {
        state.activeTabId = tab.id;
        saveState();
        renderTabs();
        openActiveTabSheet();
        refresh();
      }, 450);
    });
    ["pointerup", "pointerleave", "pointercancel"].forEach((name) => button.addEventListener(name, () => clearTimeout(pressTimer)));
    tabList.appendChild(button);
  });
}

function statusColor(departure) {
  if (!departure.hasGps) return "gray";
  if (departure.delayMinutes >= 10) return "red";
  if (departure.delayMinutes >= 3) return "orange";
  return "green";
}

function delayText(departure) {
  if (!departure.hasGps) return "Bez GPS";
  const delay = Number(departure.delayMinutes);
  if (delay < 0) return `-${Math.abs(delay)}`;
  if (delay === 0) return "0";
  return `+${delay}`;
}

function removeRule(rule) {
  const tab = activeTab();
  tab.rules = tab.rules.filter((item) => item.id !== rule.id);
  saveState();
  undoRule = { tabId: tab.id, rule: { ...rule } };
  renderRules();
  renderDepartures();
  refresh();
  showUndo();
}

function showUndo() {
  clearTimeout(undoTimer);
  $("undoToast").hidden = false;
  undoTimer = setTimeout(() => {
    $("undoToast").hidden = true;
    undoRule = null;
  }, 5000);
}

function renderDepartures() {
  const tab = activeTab();
  departureList.replaceChildren();
  if (!tab.rules.length) {
    departureList.innerHTML = '<div class="empty-state">Zatím nesledujete žádné linky. Klepnutím na + přidejte zastávku a linku.</div>';
    return;
  }
  const matches = latestDepartures
    .filter((departure) => tab.rules.some((rule) => rule.stopName === departure.stopName && rule.line === departure.line && rule.headsign === departure.headsign))
    .filter((departure) => departure.minutesUntil >= 0 && departure.minutesUntil <= state.windowMinutes)
    .sort((a, b) => a.minutesUntil - b.minutesUntil || String(a.line).localeCompare(String(b.line), "cs", { numeric: true }));
  if (!matches.length) {
    departureList.innerHTML = `<div class="empty-state">V příštích ${state.windowMinutes} min nejsou žádné odjezdy.</div>`;
    return;
  }
  matches.forEach((departure) => {
    const rule = tab.rules.find((item) => item.stopName === departure.stopName && item.line === departure.line && item.headsign === departure.headsign);
    const status = statusColor(departure);
    const row = document.createElement("article");
    row.className = `departure-row ${status}`;
    row.innerHTML =
      '<div class="swipe-action"><button type="button" aria-label="Odebrat"><svg class="icon trash-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3m3 0-1 13H7L6 7m4 4v5m4-5v5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg></button></div>' +
      '<div class="departure-content">' +
      `<div class="line-badge"><span>${escapeHtml(departure.line)}</span></div>` +
      `<div class="departure-main"><div class="stop-name">${escapeHtml(departure.stopName)}</div><div class="headsign">${escapeHtml(departure.headsign)}</div></div>` +
      `<div class="departure-right"><div class="countdown">${departure.minutesUntil < 1 ? "**" : `${departure.minutesUntil} min`}</div><div class="departure-time">${escapeHtml(departure.departureTime)}</div><div class="delay-badge">${delayText(departure)}</div></div>` +
      '</div>';
    row.querySelector(".swipe-action button").addEventListener("click", () => removeRule(rule));
    attachRowSwipe(row, rule);
    departureList.appendChild(row);
  });
}

function attachRowSwipe(row, rule) {
  const content = row.querySelector(".departure-content");
  let startX = 0;
  let deltaX = 0;
  content.addEventListener("touchstart", (event) => { startX = event.touches[0].clientX; }, { passive: true });
  content.addEventListener("touchmove", (event) => {
    deltaX = Math.min(0, event.touches[0].clientX - startX);
    if (deltaX < 0) content.style.transform = `translateX(${Math.max(deltaX, -88)}px)`;
  }, { passive: true });
  content.addEventListener("touchend", () => {
    if (deltaX < -55) content.style.transform = "translateX(-88px)";
    else content.style.transform = "";
    deltaX = 0;
  }, { passive: true });
}

async function refresh() {
  if (isRefreshing) return;
  const tab = activeTab();
  if (!tab?.rules.length) {
    latestDepartures = [];
    renderDepartures();
    updatedStatus.textContent = "Čekám na aktualizaci";
    return;
  }
  const stopNames = [...new Set(tab.rules.map((rule) => rule.stopName))];
  isRefreshing = true;
  refreshButton.querySelector(".refresh-icon")?.classList.add("spinning");
  try {
    const chunks = [];
    for (let i = 0; i < stopNames.length; i += 15) chunks.push(stopNames.slice(i, i + 15));
    const payloads = await Promise.all(chunks.map(async (chunk) => {
      const params = new URLSearchParams({ stops: chunk.join(","), window: String(state.windowMinutes) });
      const response = await fetch(`/api/departures?${params}`, { cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.json();
    }));
    latestDepartures = payloads.flatMap((payload) => Array.isArray(payload.departures) ? payload.departures : []);
    lastFetchAt = Date.now();
    offlineBanner.hidden = true;
  } catch (error) {
    offlineBanner.hidden = false;
    console.warn("Refresh failed", error);
  } finally {
    isRefreshing = false;
    refreshButton.querySelector(".refresh-icon")?.classList.remove("spinning");
    renderDepartures();
  }
}

function updateStatus() {
  if (!lastFetchAt) {
    updatedStatus.textContent = "Čekám na aktualizaci";
    return;
  }
  const seconds = Math.max(0, Math.floor((Date.now() - lastFetchAt) / 1000));
  updatedStatus.textContent = `Aktualizováno před ${seconds} s`;
}

function openSheet(sheet) {
  if (openSheetElement && openSheetElement !== sheet) {
    openSheetElement.classList.remove("open");
    openSheetElement.hidden = true;
  }
  previouslyFocused = document.activeElement;
  sheet.hidden = false;
  $("sheetBackdrop").hidden = false;
  requestAnimationFrame(() => {
    sheet.classList.add("open");
    $("sheetBackdrop").classList.add("open");
  });
  openSheetElement = sheet;
  const focusTarget = sheet.querySelector("input, button");
  setTimeout(() => focusTarget?.focus(), 50);
}

function closeSheet(sheet = openSheetElement) {
  if (!sheet) return;
  sheet.classList.remove("open");
  $("sheetBackdrop").classList.remove("open");
  setTimeout(() => {
    if (openSheetElement !== sheet) {
      sheet.hidden = true;
      if (!openSheetElement) $("sheetBackdrop").hidden = true;
    }
  }, 220);
  openSheetElement = null;
  previouslyFocused?.focus();
}

function trapSheetFocus(event) {
  if (!openSheetElement || event.key !== "Tab") return;
  const focusable = [...openSheetElement.querySelectorAll('button:not([disabled]), input:not([disabled]), [tabindex="0"]')].filter((item) => !item.hidden);
  if (!focusable.length) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
  else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
}

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && openSheetElement) closeSheet();
  trapSheetFocus(event);
});

function openActiveTabSheet() {
  $("activeTabName").value = activeTab().name;
  renderRules();
  openSheet($("activeTabSheet"));
}

function renderRules() {
  const list = $("activeTabRules");
  list.replaceChildren();
  [...activeTab().rules].sort(compareLines).forEach((rule) => {
    const row = document.createElement("div");
    row.className = "rule-row";
    row.innerHTML = `<span>${escapeHtml(rule.line)} — ${escapeHtml(rule.headsign)} · ${escapeHtml(rule.stopName)}</span><button type="button" class="rule-remove" aria-label="Odebrat linku"><svg class="icon trash-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3m3 0-1 13H7L6 7m4 4v5m4-5v5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg></button>`;
    row.querySelector("button").addEventListener("click", () => removeRule(rule));
    list.appendChild(row);
  });
  if (!activeTab().rules.length) list.textContent = "Nejsou nastavené žádné linky.";
}

function saveActiveTabName() {
  const name = $("activeTabName").value.trim();
  if (!name) {
    $("activeTabName").value = activeTab().name;
    return;
  }
  activeTab().name = name;
  saveState();
  renderTabs();
}

$("activeTabName").addEventListener("blur", saveActiveTabName);
$("activeTabName").addEventListener("change", saveActiveTabName);
$("activeTabName").addEventListener("keydown", (event) => { if (event.key === "Enter") { event.preventDefault(); saveActiveTabName(); } });

$("deleteTabButton").addEventListener("click", () => {
  if (state.tabs.length === 1) {
    activeTab().name = "Cesta do práce";
    activeTab().rules = [];
  } else {
    const index = state.tabs.findIndex((tab) => tab.id === state.activeTabId);
    state.tabs.splice(index, 1);
    state.activeTabId = state.tabs[Math.max(0, index - 1)].id;
  }
  saveState();
  closeSheet();
  renderTabs();
  renderDepartures();
  refresh();
});

$("settingsButton").addEventListener("click", () => {
  renderSettings();
  openSheet($("settingsSheet"));
});

function renderSettings() {
  document.querySelectorAll("#windowPresets button").forEach((button) => {
    if (button.dataset.window === "custom") button.classList.toggle("active", ![15, 30, 60].includes(state.windowMinutes));
    else button.classList.toggle("active", Number(button.dataset.window) === state.windowMinutes);
  });
  document.querySelectorAll("#themeOptions button").forEach((button) => button.classList.toggle("active", button.dataset.theme === state.theme));
  const custom = ![15, 30, 60].includes(state.windowMinutes);
  $("customWindow").hidden = !custom;
  if (custom) scrollMinuteWheelTo(state.windowMinutes);
  renderTabOrder();
}

let minuteWheelInitialized = false;
let minuteWheelTimer = null;

function initializeMinuteWheel() {
  if (minuteWheelInitialized) return;
  minuteWheelInitialized = true;
  const options = $("minuteWheelOptions");
  for (let minutes = 5; minutes <= 90; minutes += 1) {
    const option = document.createElement("button");
    option.type = "button";
    option.className = "minute-option";
    option.dataset.minutes = String(minutes);
    option.textContent = `${minutes} min`;
    option.addEventListener("click", () => scrollMinuteWheelTo(minutes));
    options.appendChild(option);
  }
  $("customWindow").addEventListener("scroll", () => {
    clearTimeout(minuteWheelTimer);
    minuteWheelTimer = setTimeout(() => {
      const wheel = $("customWindow");
      const wheelRect = wheel.getBoundingClientRect();
      const wheelCenter = wheelRect.top + wheelRect.height / 2;
      const closest = [...wheel.querySelectorAll(".minute-option")].reduce((best, option) =>
        Math.abs(option.getBoundingClientRect().top + option.getBoundingClientRect().height / 2 - wheelCenter) <
        Math.abs(best.getBoundingClientRect().top + best.getBoundingClientRect().height / 2 - wheelCenter) ? option : best
      );
      const minutes = Math.max(5, Math.min(90, Number(closest.dataset.minutes)));
      [...wheel.querySelectorAll(".minute-option")].forEach((option) => option.classList.toggle("active", option === closest));
      scrollMinuteWheelTo(minutes);
      state.windowMinutes = minutes;
      saveState();
      refresh();
    }, 120);
  }, { passive: true });
}

function scrollMinuteWheelTo(minutes) {
  initializeMinuteWheel();
  const wheel = $("customWindow");
  const option = [...wheel.querySelectorAll(".minute-option")]
    .find((item) => Number(item.dataset.minutes) === Math.max(5, Math.min(90, minutes)));
  if (!option) return;
  requestAnimationFrame(() => {
    const optionRect = option.getBoundingClientRect();
    const wheelRect = wheel.getBoundingClientRect();
    wheel.scrollTop += optionRect.top + optionRect.height / 2 - (wheelRect.top + wheelRect.height / 2);
  });
}

function setWindow(value) {
  state.windowMinutes = Math.max(1, Math.min(180, value));
  saveState();
  renderSettings();
  refresh();
}

document.querySelectorAll("#windowPresets button").forEach((button) => button.addEventListener("click", () => {
  if (button.dataset.window === "custom") {
    $("customWindow").hidden = false;
    initializeMinuteWheel();
    document.querySelectorAll("#windowPresets button").forEach((item) => item.classList.toggle("active", item === button));
    scrollMinuteWheelTo([15, 30, 60].includes(state.windowMinutes) ? 30 : state.windowMinutes);
  } else setWindow(Number(button.dataset.window));
}));

document.querySelectorAll("#themeOptions button").forEach((button) => button.addEventListener("click", () => {
  state.theme = button.dataset.theme;
  saveState();
  applyTheme();
  renderSettings();
}));

function renderTabOrder() {
  const list = $("tabOrderList");
  list.replaceChildren();
  state.tabs.forEach((tab, index) => {
    const row = document.createElement("div");
    row.className = "tab-order-row";
    row.dataset.tabId = tab.id;
    row.innerHTML = `<span>${escapeHtml(tab.name)}</span><button type="button" class="tab-drag-handle" draggable="true" aria-label="Přesunout záložku ${escapeHtml(tab.name)}"><span class="drag-lines" aria-hidden="true"></span></button>`;
    const handle = row.querySelector(".tab-drag-handle");

    handle.addEventListener("dragstart", (event) => {
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", tab.id);
      row.classList.add("dragging");
    });
    handle.addEventListener("dragend", () => {
      row.classList.remove("dragging");
      list.querySelectorAll(".drag-over").forEach((item) => item.classList.remove("drag-over"));
    });

    row.addEventListener("dragover", (event) => {
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      list.querySelectorAll(".drag-over").forEach((item) => item.classList.remove("drag-over"));
      if (!row.classList.contains("dragging")) row.classList.add("drag-over");
    });
    row.addEventListener("drop", (event) => {
      event.preventDefault();
      const fromId = event.dataTransfer.getData("text/plain");
      reorderTab(fromId, tab.id);
    });

    attachPointerTabDrag(handle, row);
    list.appendChild(row);
  });
}

function reorderTab(fromId, toId) {
  if (!fromId || !toId || fromId === toId) {
    renderTabOrder();
    return;
  }
  const fromIndex = state.tabs.findIndex((tab) => tab.id === fromId);
  const toIndex = state.tabs.findIndex((tab) => tab.id === toId);
  if (fromIndex < 0 || toIndex < 0) return;
  const [tab] = state.tabs.splice(fromIndex, 1);
  state.tabs.splice(toIndex, 0, tab);
  saveState();
  renderTabs();
  renderTabOrder();
}

function attachPointerTabDrag(handle, sourceRow) {
  let pointerTargetId = null;
  handle.addEventListener("pointerdown", (event) => {
    if (event.pointerType === "mouse") return;
    pointerTargetId = null;
    sourceRow.classList.add("dragging");
    handle.setPointerCapture(event.pointerId);
  });
  handle.addEventListener("pointermove", (event) => {
    if (!handle.hasPointerCapture(event.pointerId)) return;
    handle.style.pointerEvents = "none";
    const target = document.elementFromPoint(event.clientX, event.clientY)?.closest(".tab-order-row");
    handle.style.pointerEvents = "";
    $("tabOrderList").querySelectorAll(".drag-over").forEach((row) => row.classList.remove("drag-over"));
    if (target && target !== sourceRow) {
      target.classList.add("drag-over");
      pointerTargetId = target.dataset.tabId;
    } else {
      pointerTargetId = null;
    }
  });
  handle.addEventListener("pointerup", (event) => {
    if (!handle.hasPointerCapture(event.pointerId)) return;
    handle.releasePointerCapture(event.pointerId);
    sourceRow.classList.remove("dragging");
    $("tabOrderList").querySelectorAll(".drag-over").forEach((row) => row.classList.remove("drag-over"));
    if (pointerTargetId) reorderTab(sourceRow.dataset.tabId, pointerTargetId);
  });
  handle.addEventListener("pointercancel", () => {
    sourceRow.classList.remove("dragging");
    $("tabOrderList").querySelectorAll(".drag-over").forEach((row) => row.classList.remove("drag-over"));
  });
}

$("addTabButton").addEventListener("click", () => {
  $("newTabName").value = "";
  $("saveNewTabButton").disabled = true;
  openSheet($("newTabSheet"));
});
$("newTabName").addEventListener("input", () => { $("saveNewTabButton").disabled = !$("newTabName").value.trim(); });
$("saveNewTabButton").addEventListener("click", () => {
  const name = $("newTabName").value.trim();
  if (!name) return;
  const tab = { id: createId("tab"), name, rules: [] };
  state.tabs.push(tab);
  state.activeTabId = tab.id;
  saveState();
  closeSheet();
  renderTabs();
  renderDepartures();
});

$("grabHandle").addEventListener("click", openActiveTabSheet);
$("grabHandle").addEventListener("touchstart", (event) => { $("grabHandle").dataset.touchY = event.touches[0].clientY; }, { passive: true });
$("grabHandle").addEventListener("touchend", (event) => {
  if (Number($("grabHandle").dataset.touchY) - event.changedTouches[0].clientY > 50) openActiveTabSheet();
});

document.querySelectorAll("[data-close-sheet]").forEach((button) => button.addEventListener("click", () => closeSheet()));
$("sheetBackdrop").addEventListener("click", () => closeSheet());

$("addLineFab").addEventListener("click", openLineSheet);
async function openLineSheet() {
  $("stopSearch").value = "";
  $("pairPicker").hidden = true;
  $("stopResults").replaceChildren();
  openSheet($("lineSheet"));
  if (!stopsCache.length) {
    try {
      const response = await fetch("/api/stops", { cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      stopsCache = await response.json();
    } catch (error) {
      $("stopResults").textContent = "Zastávky se nepodařilo načíst.";
      return;
    }
  }
  renderStopResults("");
  $("stopSearch").focus();
}

function renderStopResults(query) {
  const needle = normalizeText(query);
  $("stopResults").replaceChildren();
  stopsCache.filter((name) => !needle || normalizeText(name).includes(needle)).slice(0, 50).forEach((name) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "stop-option";
    button.textContent = name;
    button.addEventListener("click", () => selectStop(name));
    $("stopResults").appendChild(button);
  });
}
$("stopSearch").addEventListener("input", () => renderStopResults($("stopSearch").value));
async function selectStop(stopName) {
  $("selectedStopName").textContent = stopName;
  $("pairPicker").hidden = false;
  $("pairResults").textContent = "Načítám…";
  try {
    const params = new URLSearchParams({ stops: stopName, window: "120" });
    const response = await fetch(`/api/departures?${params}`, { cache: "no-store" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const payload = await response.json();
    const pairs = new Map();
    (payload.departures || []).forEach((departure) => pairs.set(`${departure.line}\u001f${departure.headsign}`, departure));
    $("pairResults").replaceChildren();
    if (!pairs.size) { $("pairResults").textContent = "Aktuálně nejsou k dispozici žádné odjezdy."; return; }
    [...pairs.values()].sort(compareLines).forEach((departure) => {
      const label = document.createElement("label");
      label.className = "pair-option";
      label.innerHTML = `<input type="checkbox" data-stop-name="${escapeHtml(departure.stopName)}" data-line="${escapeHtml(departure.line)}" data-headsign="${escapeHtml(departure.headsign)}"><span>${escapeHtml(departure.line)} — ${escapeHtml(departure.headsign)}</span>`;
      $("pairResults").appendChild(label);
    });
  } catch (error) {
    $("pairResults").textContent = "Linky se nepodařilo načíst.";
  }
}

$("saveLineButton").addEventListener("click", () => {
  const tab = activeTab();
  $("pairResults").querySelectorAll("input:checked").forEach((input) => {
    const pair = { stopName: input.dataset.stopName, line: input.dataset.line, headsign: input.dataset.headsign };
    if (!tab.rules.some((rule) => rule.stopName === pair.stopName && rule.line === pair.line && rule.headsign === pair.headsign)) {
      tab.rules.push({ id: createId("rule"), ...pair });
    }
  });
  tab.rules.sort(compareLines);
  saveState();
  closeSheet();
  renderDepartures();
  refresh();
});

$("undoRemoveButton").addEventListener("click", () => {
  if (!undoRule) return;
  const tab = state.tabs.find((item) => item.id === undoRule.tabId);
  if (tab && !tab.rules.some((rule) => rule.stopName === undoRule.rule.stopName && rule.line === undoRule.rule.line && rule.headsign === undoRule.rule.headsign)) {
    tab.rules.push(undoRule.rule);
    tab.rules.sort(compareLines);
    saveState();
  }
  $("undoToast").hidden = true;
  undoRule = null;
  clearTimeout(undoTimer);
  renderRules();
  renderDepartures();
  refresh();
});

refreshButton.addEventListener("click", refresh);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && Date.now() - lastFetchAt > 15000 && activeTab()?.rules.length) refresh();
});

let touchStartY = 0;
document.addEventListener("touchstart", (event) => { touchStartY = event.touches[0].clientY; }, { passive: true });
document.addEventListener("touchend", (event) => {
  if (window.scrollY === 0 && event.changedTouches[0].clientY - touchStartY > 80) refresh();
}, { passive: true });

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => navigator.serviceWorker.register("/sw.js").catch(console.warn));
}

applyTheme();
renderTabs();
renderDepartures();
setInterval(updateStatus, 1000);
setInterval(() => {
  if (document.visibilityState === "visible" && activeTab()?.rules.length) refresh();
}, 30000);
refresh();
