const STORAGE_KEY = "brno_commute_v1";

let state = loadState();
let stopsCache = [];
let selectedStopName = "";
let latestDepartures = [];
let lastFetchAt = 0;
let pollTimer = null;
let statusTimer = null;
let isRefreshing = false;

const tabList = document.getElementById("tabList");
const departureList = document.getElementById("departureList");
const windowInput = document.getElementById("windowInput");
const refreshButton = document.getElementById("refreshButton");
const updatedStatus = document.getElementById("updatedStatus");
const offlineBanner = document.getElementById("offlineBanner");
const lineDialog = document.getElementById("lineDialog");
const stopSearch = document.getElementById("stopSearch");
const stopResults = document.getElementById("stopResults");
const pairPicker = document.getElementById("pairPicker");
const pairResults = document.getElementById("pairResults");
const selectedStopNameElement = document.getElementById("selectedStopName");
const editRulesDialog = document.getElementById("editRulesDialog");
const rulesList = document.getElementById("rulesList");
const tabDialog = document.getElementById("tabDialog");
const tabDialogTitle = document.getElementById("tabDialogTitle");
const tabNameInput = document.getElementById("tabNameInput");
const deleteTabButton = document.getElementById("deleteTabButton");

windowInput.value = String(state.windowMinutes);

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
        name: String(
          tab.id === "tab_1" && tab.name === "Commute"
            ? "Cesta do práce"
            : tab.name || "Záložka",
        ),
        rules: Array.isArray(tab.rules)
          ? tab.rules.map((rule) => ({
              id: String(rule.id || createId("rule")),
              stopName: String(rule.stopName || ""),
              line: String(rule.line || ""),
              headsign: String(rule.headsign || ""),
            }))
          : [],
      }));
      parsed.windowMinutes = Math.max(1, Math.min(180, Number(parsed.windowMinutes) || 30));
      if (!parsed.tabs.some((tab) => tab.id === parsed.activeTabId)) {
        parsed.activeTabId = parsed.tabs[0].id;
      }
      return parsed;
    }
  } catch (error) {
    console.warn("Could not read local state", error);
  }
  return {
    activeTabId: "tab_1",
    windowMinutes: 30,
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
  return String(value)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLocaleLowerCase("cs");
}

function compareLines(first, second) {
  return String(first.line).localeCompare(String(second.line), "cs", { numeric: true }) ||
    String(first.headsign).localeCompare(String(second.headsign), "cs") ||
    String(first.stopName).localeCompare(String(second.stopName), "cs");
}

function renderTabs() {
  tabList.replaceChildren();
  for (const tab of state.tabs) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `tab${tab.id === state.activeTabId ? " active" : ""}`;
    button.textContent = tab.name;
    button.addEventListener("click", () => {
      state.activeTabId = tab.id;
      saveState();
      renderTabs();
      refresh();
    });
    tabList.appendChild(button);
  }
  const active = activeTab();
  document.getElementById("editTabButton").hidden = !active;
}

function statusColor(departure) {
  if (!departure.hasGps) return "gray";
  if (departure.delayMinutes >= 10) return "red";
  if (departure.delayMinutes >= 3) return "orange";
  return "green";
}

function delayText(departure) {
  if (!departure.hasGps) return "plán";
  const delay = Number(departure.delayMinutes);
  if (delay < 0) return `-${Math.abs(delay)}`;
  if (delay === 0) return "0";
  return `+${delay}`;
}

function renderDepartures() {
  const tab = activeTab();
  departureList.replaceChildren();

  if (!tab.rules.length) {
    departureList.innerHTML =
      '<div class="empty-state">Zatím nesledujete žádné linky. Klepnutím na + přidejte zastávku a linku.</div>';
    return;
  }

  const matches = latestDepartures
    .filter((departure) =>
      tab.rules.some(
        (rule) =>
          rule.stopName === departure.stopName &&
          rule.line === departure.line &&
          rule.headsign === departure.headsign,
      ),
    )
    .filter(
      (departure) =>
        departure.minutesUntil >= 0 &&
        departure.minutesUntil <= state.windowMinutes,
    )
    .sort((a, b) =>
      a.minutesUntil - b.minutesUntil ||
      String(a.line).localeCompare(String(b.line), "cs", { numeric: true }),
    );

  if (!matches.length) {
    departureList.innerHTML =
      `<div class="empty-state">V příštích ${state.windowMinutes} min nejsou žádné odjezdy.</div>`;
    return;
  }

  for (const departure of matches) {
    const row = document.createElement("article");
    row.className = `departure-row ${statusColor(departure)}`;

    const badge = document.createElement("div");
    badge.className = "line-badge";
    badge.innerHTML = `<span>${escapeHtml(departure.line)}</span>`;

    const main = document.createElement("div");
    main.className = "departure-main";
    main.innerHTML =
      `<div class="headsign">${escapeHtml(departure.headsign)}</div>` +
      `<div class="stop-name">${escapeHtml(departure.stopName)}</div>`;

    const right = document.createElement("div");
    right.className = "departure-right";
    right.innerHTML =
      `<div class="countdown-row">` +
      `<div class="countdown">${departure.minutesUntil < 1 ? "**" : `${departure.minutesUntil} min`}</div>` +
      `<div class="departure-time">${escapeHtml(departure.departureTime)}</div>` +
      `</div>` +
      `<div class="delay-badge">${delayText(departure)}</div>`;

    row.append(badge, main, right);
    departureList.appendChild(row);
  }
}

function escapeHtml(value) {
  const element = document.createElement("div");
  element.textContent = String(value);
  return element.innerHTML;
}

async function refresh() {
  if (isRefreshing) return;
  const tab = activeTab();
  if (!tab?.rules.length) {
    latestDepartures = [];
    renderDepartures();
    updatedStatus.textContent = "";
    return;
  }

  const stopNames = [...new Set(tab.rules.map((rule) => rule.stopName))];
  if (!stopNames.length) return;

  isRefreshing = true;
  refreshButton.classList.add("spinning");
  try {
    const chunks = [];
    for (let index = 0; index < stopNames.length; index += 15) {
      chunks.push(stopNames.slice(index, index + 15));
    }
    const payloads = await Promise.all(chunks.map(async (chunk) => {
      const params = new URLSearchParams({
        stops: chunk.join(","),
        window: String(state.windowMinutes),
      });
      const response = await fetch(`/api/departures?${params}`, { cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.json();
    }));
    latestDepartures = payloads.flatMap((payload) =>
      Array.isArray(payload.departures) ? payload.departures : [],
    );
    lastFetchAt = Date.now();
    offlineBanner.hidden = true;
  } catch (error) {
    offlineBanner.hidden = false;
    console.warn("Refresh failed", error);
  } finally {
    isRefreshing = false;
    refreshButton.classList.remove("spinning");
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

function schedulePolling() {
  clearInterval(pollTimer);
  pollTimer = setInterval(() => {
    if (document.visibilityState === "visible" && activeTab()?.rules.length) refresh();
  }, 30000);
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    if (Date.now() - lastFetchAt > 15000 && activeTab()?.rules.length) refresh();
  }
});

refreshButton.addEventListener("click", refresh);

windowInput.addEventListener("change", () => {
  const value = Math.max(1, Math.min(180, Number(windowInput.value) || 30));
  state.windowMinutes = value;
  windowInput.value = String(value);
  saveState();
  refresh();
});

document.getElementById("addTabButton").addEventListener("click", () => {
  tabDialogTitle.textContent = "Nová záložka";
  tabNameInput.value = "";
  deleteTabButton.hidden = true;
  tabDialog.dataset.mode = "create";
  tabDialog.showModal();
  tabNameInput.focus();
});

document.getElementById("editTabButton").addEventListener("click", () => {
  tabDialogTitle.textContent = "Upravit záložku";
  tabNameInput.value = activeTab().name;
  deleteTabButton.hidden = false;
  tabDialog.dataset.mode = "edit";
  tabDialog.showModal();
  tabNameInput.focus();
});

deleteTabButton.addEventListener("click", () => {
  if (state.tabs.length === 1) {
    activeTab().name = "Cesta do práce";
    activeTab().rules = [];
  } else {
    const index = state.tabs.findIndex((tab) => tab.id === state.activeTabId);
    state.tabs.splice(index, 1);
    state.activeTabId = state.tabs[Math.max(0, index - 1)].id;
  }
  saveState();
  tabDialog.close();
  renderTabs();
  refresh();
});

document.getElementById("saveTabButton").addEventListener("click", () => {
  const name = tabNameInput.value.trim();
  if (!name) return;
  if (tabDialog.dataset.mode === "create") {
    const tab = { id: createId("tab"), name, rules: [] };
    state.tabs.push(tab);
    state.activeTabId = tab.id;
  } else {
    activeTab().name = name;
  }
  saveState();
  tabDialog.close();
  renderTabs();
  renderDepartures();
});

document.getElementById("addLineFab").addEventListener("click", openLineDialog);
document.getElementById("lineDialog").addEventListener("close", resetLineDialog);

async function openLineDialog() {
  lineDialog.showModal();
  stopSearch.value = "";
  pairPicker.hidden = true;
  selectedStopName = "";
  stopResults.replaceChildren();
  if (!stopsCache.length) {
    try {
      const response = await fetch("/api/stops", { cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      stopsCache = await response.json();
    } catch (error) {
      stopResults.textContent = "Zastávky se nepodařilo načíst.";
      return;
    }
  }
  renderStopResults("");
  stopSearch.focus();
}

function resetLineDialog() {
  selectedStopName = "";
  pairPicker.hidden = true;
  pairResults.replaceChildren();
}

function renderStopResults(query) {
  const needle = normalizeText(query);
  stopResults.replaceChildren();
  stopsCache
    .filter((name) => !needle || normalizeText(name).includes(needle))
    .slice(0, 50)
    .forEach((name) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "stop-option";
      button.textContent = name;
      button.addEventListener("click", () => selectStop(name));
      stopResults.appendChild(button);
    });
}

stopSearch.addEventListener("input", () => renderStopResults(stopSearch.value));

async function selectStop(stopName) {
  selectedStopName = stopName;
  selectedStopNameElement.textContent = stopName;
  pairPicker.hidden = false;
  pairResults.textContent = "Načítám…";
  try {
    const params = new URLSearchParams({ stops: stopName, window: "120" });
    const response = await fetch(`/api/departures?${params}`, { cache: "no-store" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const payload = await response.json();
    const pairs = new Map();
    for (const departure of payload.departures || []) {
      pairs.set(`${departure.line}\u001f${departure.headsign}`, departure);
    }
    pairResults.replaceChildren();
    if (!pairs.size) {
      pairResults.textContent = "Aktuálně nejsou k dispozici žádné odjezdy.";
      return;
    }
    for (const departure of [...pairs.values()].sort(compareLines)) {
      const label = document.createElement("label");
      label.className = "pair-option";
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.dataset.stopName = departure.stopName;
      checkbox.dataset.line = departure.line;
      checkbox.dataset.headsign = departure.headsign;
      const text = document.createElement("span");
      text.textContent = `${departure.line} — ${departure.headsign}`;
      label.append(checkbox, text);
      pairResults.appendChild(label);
    }
  } catch (error) {
    pairResults.textContent = "Linky se nepodařilo načíst.";
  }
}

document.getElementById("saveLineButton").addEventListener("click", () => {
  const tab = activeTab();
  const pairs = [...pairResults.querySelectorAll("input:checked")].map((input) => ({
    stopName: input.dataset.stopName,
    line: input.dataset.line,
    headsign: input.dataset.headsign,
  }));

  for (const pair of pairs) {
    if (
      !tab.rules.some(
        (rule) =>
          rule.stopName === pair.stopName &&
          rule.line === pair.line &&
          rule.headsign === pair.headsign,
      )
    ) {
      tab.rules.push({ id: createId("rule"), ...pair });
    }
  }

  tab.rules.sort(compareLines);
  saveState();
  lineDialog.close();
  renderDepartures();
  refresh();
});

document.getElementById("editRulesButton").addEventListener("click", () => {
  renderRules();
  editRulesDialog.showModal();
});

function renderRules() {
  rulesList.replaceChildren();
  for (const rule of [...activeTab().rules].sort(compareLines)) {
    const row = document.createElement("div");
    row.className = "rule-row";
    const text = document.createElement("span");
    text.textContent = `${rule.line} — ${rule.headsign} · ${rule.stopName}`;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "rule-remove";
    remove.textContent = "Odebrat";
    remove.addEventListener("click", () => {
      activeTab().rules = activeTab().rules.filter((item) => item.id !== rule.id);
      saveState();
      renderRules();
      renderDepartures();
      refresh();
    });
    row.append(text, remove);
    rulesList.appendChild(row);
  }
  if (!activeTab().rules.length) {
    rulesList.textContent = "Nejsou nastavené žádné linky.";
  }
}

let touchStartY = 0;
document.addEventListener("touchstart", (event) => {
  touchStartY = event.touches[0].clientY;
}, { passive: true });
document.addEventListener("touchend", (event) => {
  if (window.scrollY === 0 && event.changedTouches[0].clientY - touchStartY > 80) {
    refresh();
  }
}, { passive: true });

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(console.warn);
  });
}

renderTabs();
renderDepartures();
schedulePolling();
statusTimer = setInterval(updateStatus, 1000);
refresh();
