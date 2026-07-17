/*
 * background.js  (MV3 service worker)
 * =========================================================================
 * Universal Popunder Shield — central coordinator.
 *
 * Responsibilities:
 *   - Own the canonical configuration (chrome.storage.sync).
 *   - Serve config to content scripts + popup.
 *   - Maintain per-tab block counters (in memory) + a global aggregate
 *     (persisted so the popup can show lifetime totals).
 *   - Keep the toolbar badge in sync with the active tab's blocked count.
 *   - Broadcast config changes so live tabs re-apply protection instantly.
 *
 * The service worker can be torn down at any time, so all durable state
 * lives in chrome.storage. In-memory maps are treated as caches that can be
 * rebuilt lazily.
 * =========================================================================
 */

'use strict';

// Load shared utilities into the worker's global scope.
importScripts('utils.js');

const U = self.UPS_UTILS;

/* ------------------------------------------------------------------------
 * In-memory caches (rebuilt on demand; never the source of truth).
 * ---------------------------------------------------------------------- */

// tabId -> counts object ({popup, redirect, ...}). Cleared when a tab
// navigates (top-frame) or closes.
const tabCounts = new Map();

// Cached config. May be null until first load.
let cachedConfig = null;

/* ------------------------------------------------------------------------
 * Config persistence
 * ---------------------------------------------------------------------- */

async function loadConfig() {
  if (cachedConfig) return cachedConfig;
  try {
    const data = await chrome.storage.sync.get(U.STORAGE_KEY);
    cachedConfig = U.mergeConfig(data ? data[U.STORAGE_KEY] : null);
  } catch (_e) {
    cachedConfig = U.mergeConfig(null);
  }
  return cachedConfig;
}

async function saveConfig(config) {
  cachedConfig = U.mergeConfig(config);
  try {
    await chrome.storage.sync.set({ [U.STORAGE_KEY]: cachedConfig });
  } catch (_e) {
    // sync quota / offline: fall back to local so we don't lose settings.
    try {
      await chrome.storage.local.set({ [U.STORAGE_KEY]: cachedConfig });
    } catch (_e2) { /* give up silently */ }
  }
  await broadcastConfig();
  return cachedConfig;
}

/**
 * Push the current config to every tab so live pages re-apply protection.
 */
async function broadcastConfig() {
  const config = await loadConfig();
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({});
  } catch (_e) { /* ignore */ }
  for (const tab of tabs) {
    if (!tab.id) continue;
    chrome.tabs.sendMessage(
      tab.id,
      { action: U.ACTIONS.CONFIG_UPDATED, config },
      () => void chrome.runtime.lastError // swallow "no receiver" errors
    );
  }
}

/* ------------------------------------------------------------------------
 * Counters + badge
 * ---------------------------------------------------------------------- */

function getTabCounts(tabId) {
  let c = tabCounts.get(tabId);
  if (!c) {
    c = U.emptyCounts();
    tabCounts.set(tabId, c);
  }
  return c;
}

async function bumpCount(tabId, type) {
  if (typeof tabId !== 'number' || tabId < 0) return;
  const counts = getTabCounts(tabId);
  if (type in counts) counts[type] += 1;

  await bumpLifetime(type);
  updateBadge(tabId);
}

/**
 * Lifetime totals are persisted so the popup can display them across
 * service-worker restarts.
 */
async function bumpLifetime(type) {
  try {
    const key = 'ups_lifetime_v1';
    const data = await chrome.storage.local.get(key);
    const totals = data[key] || U.emptyCounts();
    if (type in totals) totals[type] += 1;
    else totals[type] = 1;
    await chrome.storage.local.set({ [key]: totals });
  } catch (_e) { /* ignore */ }
}

function updateBadge(tabId) {
  const counts = tabCounts.get(tabId);
  const total = U.totalCount(counts);
  const text = total > 0 ? (total > 999 ? '999+' : String(total)) : '';
  try {
    chrome.action.setBadgeBackgroundColor({ color: '#dc2626', tabId });
    chrome.action.setBadgeText({ text, tabId });
  } catch (_e) { /* tab may be gone */ }
}

/* ------------------------------------------------------------------------
 * Message handling
 * ---------------------------------------------------------------------- */

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // Route asynchronously; return true to keep the channel open.
  handleMessage(msg, sender).then(sendResponse).catch((err) => {
    sendResponse({ ok: false, error: String(err && err.message || err) });
  });
  return true;
});

async function handleMessage(msg, sender) {
  if (!msg || typeof msg !== 'object') return { ok: false };
  const tabId = sender && sender.tab ? sender.tab.id : undefined;

  switch (msg.action) {
    case U.ACTIONS.GET_CONFIG: {
      const config = await loadConfig();
      return { ok: true, config };
    }

    case U.ACTIONS.REPORT_BLOCK: {
      // A content/MAIN-world guard reported a blocked event.
      if (typeof tabId === 'number' && msg.type) {
        await bumpCount(tabId, msg.type);
      }
      return { ok: true };
    }

    case U.ACTIONS.GET_STATE: {
      const config = await loadConfig();
      const active = await getActiveTabId();
      const counts = tabCounts.get(active) || U.emptyCounts();
      const lifetime = await getLifetime();
      return { ok: true, config, counts, lifetime, tabId: active };
    }

    case U.ACTIONS.SET_ENABLED: {
      const config = await loadConfig();
      config.enabled = !!msg.value;
      await saveConfig(config);
      return { ok: true, config };
    }

    case U.ACTIONS.SET_DEV_MODE: {
      const config = await loadConfig();
      config.devMode = !!msg.value;
      await saveConfig(config);
      return { ok: true, config };
    }

    case U.ACTIONS.SET_FEATURE: {
      const config = await loadConfig();
      const key = String(msg.feature || '');
      // Only accept known feature keys so page/popup input can't inject junk.
      if (config.features && Object.prototype.hasOwnProperty.call(config.features, key)) {
        config.features[key] = !!msg.value;
        await saveConfig(config);
      }
      return { ok: true, config };
    }

    case U.ACTIONS.ADD_WHITELIST: {
      const config = await loadConfig();
      const host = U.normalizeHost(msg.host || '');
      if (host && !config.whitelist.includes(host)) {
        config.whitelist.push(host);
        await saveConfig(config);
      }
      return { ok: true, config };
    }

    case U.ACTIONS.REMOVE_WHITELIST: {
      const config = await loadConfig();
      const host = U.normalizeHost(msg.host || '');
      config.whitelist = config.whitelist.filter((h) => h !== host);
      await saveConfig(config);
      return { ok: true, config };
    }

    case U.ACTIONS.RESET_COUNTS: {
      const active = await getActiveTabId();
      if (typeof active === 'number') {
        tabCounts.set(active, U.emptyCounts());
        updateBadge(active);
      }
      try { await chrome.storage.local.set({ 'ups_lifetime_v1': U.emptyCounts() }); } catch (_e) {}
      return { ok: true };
    }

    default:
      return { ok: false, error: 'unknown action: ' + msg.action };
  }
}

async function getLifetime() {
  try {
    const data = await chrome.storage.local.get('ups_lifetime_v1');
    return data['ups_lifetime_v1'] || U.emptyCounts();
  } catch (_e) {
    return U.emptyCounts();
  }
}

async function getActiveTabId() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return tab ? tab.id : undefined;
  } catch (_e) {
    return undefined;
  }
}

/* ------------------------------------------------------------------------
 * Tab lifecycle -> reset counters/badge
 * ---------------------------------------------------------------------- */

chrome.tabs.onRemoved.addListener((tabId) => {
  tabCounts.delete(tabId);
});

// Clear counters when the TOP frame navigates to a new document.
chrome.webNavigation.onCommitted.addListener((details) => {
  if (details.frameId !== 0) return;
  // Ignore in-page (hash / history) transitions which keep the document.
  const t = details.transitionType;
  if (t === 'reload' || t === 'link' || t === 'typed' || t === 'auto_bookmark' ||
      t === 'generated' || t === 'start_page' || t === 'form_submit' ||
      t === 'keyword' || t === 'keyword_generated') {
    tabCounts.set(details.tabId, U.emptyCounts());
    updateBadge(details.tabId);
  }
});

// Keep badge accurate when the user switches tabs.
chrome.tabs.onActivated.addListener(({ tabId }) => {
  updateBadge(tabId);
});

/* ------------------------------------------------------------------------
 * React to external storage changes (e.g. sync from another device).
 * ---------------------------------------------------------------------- */

chrome.storage.onChanged.addListener((changes, area) => {
  if ((area === 'sync' || area === 'local') && changes[U.STORAGE_KEY]) {
    cachedConfig = U.mergeConfig(changes[U.STORAGE_KEY].newValue);
    broadcastConfig();
  }
});

/* ------------------------------------------------------------------------
 * Install / startup
 * ---------------------------------------------------------------------- */

chrome.runtime.onInstalled.addListener(async () => {
  const config = await loadConfig();
  await saveConfig(config); // normalize + persist defaults on first install.
});

chrome.runtime.onStartup.addListener(() => {
  loadConfig();
});

// Warm the cache as soon as the worker spins up.
loadConfig();
