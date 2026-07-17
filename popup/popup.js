/*
 * popup/popup.js  — PHASE 7
 * =========================================================================
 * Full popup controller for the Universal Popunder Shield.
 *
 * Talks exclusively to the background service worker (which owns the
 * canonical config in chrome.storage). Responsibilities:
 *   - render master / whitelist / developer toggles,
 *   - render session (this-tab) and lifetime block statistics with a scope
 *     switch, and a reset control,
 *   - render + edit the per-feature module toggles,
 *   - render + edit the per-site whitelist,
 *   - live-refresh the session counts while the popup is open.
 *
 * No inline scripts / no eval — MV3 CSP safe. All DOM is created via
 * textContent / typed element creation (never innerHTML) so nothing here can
 * be an injection vector.
 * =========================================================================
 */

'use strict';

const ACTIONS = {
  GET_STATE: 'ups:getState',
  SET_ENABLED: 'ups:setEnabled',
  SET_DEV_MODE: 'ups:setDevMode',
  SET_FEATURE: 'ups:setFeature',
  ADD_WHITELIST: 'ups:addWhitelist',
  REMOVE_WHITELIST: 'ups:removeWhitelist',
  RESET_COUNTS: 'ups:resetCounts'
};

// Count categories rendered in the stats grid (order matters for layout).
const COUNT_KEYS = ['popup', 'redirect', 'clickunder', 'script', 'iframe', 'navigation', 'network'];

const el = (id) => document.getElementById(id);

/* --------------------------------------------------------------------------
 * Local UI state
 * ------------------------------------------------------------------------ */
const ui = {
  scope: 'session',   // 'session' | 'lifetime'
  config: null,
  counts: {},         // this-tab counts
  lifetime: {},       // persisted totals
  host: '',
  refreshTimer: null
};

/* --------------------------------------------------------------------------
 * Messaging helper
 * ------------------------------------------------------------------------ */
function send(message) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(message, (resp) => {
        void chrome.runtime.lastError;
        resolve(resp || {});
      });
    } catch (_e) {
      resolve({});
    }
  });
}

async function activeHost() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab && tab.url) {
      try { return new URL(tab.url).hostname || ''; } catch (_e) { return ''; }
    }
  } catch (_e) { /* ignore */ }
  return '';
}

/* --------------------------------------------------------------------------
 * Host normalization (mirror of utils.normalizeHost; popup has no utils.js).
 * ------------------------------------------------------------------------ */
function normalizeHost(host) {
  if (!host) return '';
  host = String(host).toLowerCase().trim();
  // Accept a pasted URL and reduce to hostname.
  if (host.includes('/') || host.includes(':')) {
    try { host = new URL(host.includes('://') ? host : 'http://' + host).hostname; }
    catch (_e) { /* keep as-is */ }
  }
  return host.startsWith('www.') ? host.slice(4) : host;
}

function hostWhitelisted(host, config) {
  if (!config || !Array.isArray(config.whitelist)) return false;
  host = normalizeHost(host);
  return config.whitelist.some((w) => {
    w = normalizeHost(w);
    return host === w || host.endsWith('.' + w);
  });
}

/* --------------------------------------------------------------------------
 * Rendering
 * ------------------------------------------------------------------------ */

function renderHeaderBadge() {
  const badge = el('ups-badge');
  const enabled = ui.config && ui.config.enabled !== false;
  const wl = hostWhitelisted(ui.host, ui.config);
  badge.classList.remove('ups-badge--on', 'ups-badge--off', 'ups-badge--wl');
  if (!enabled) {
    badge.textContent = 'OFF';
    badge.classList.add('ups-badge--off');
  } else if (wl) {
    badge.textContent = 'WHITELISTED';
    badge.classList.add('ups-badge--wl');
  } else {
    badge.textContent = 'ON';
    badge.classList.add('ups-badge--on');
  }
}

function renderToggles() {
  const c = ui.config || {};
  el('ups-enabled').checked = c.enabled !== false;
  el('ups-dev').checked = !!c.devMode;

  const wl = hostWhitelisted(ui.host, c);
  const wlToggle = el('ups-wl-toggle');
  // Whitelisting only makes sense on a real host.
  const hasHost = !!ui.host;
  wlToggle.checked = wl;
  wlToggle.disabled = !hasHost;
  el('ups-wl-hint').textContent = hasHost
    ? (wl ? 'Protection OFF here' : 'Disable protection here')
    : 'No site in focus';

  // Per-feature toggles.
  const feats = c.features || {};
  document.querySelectorAll('.ups-feature input[data-feature]').forEach((input) => {
    const key = input.getAttribute('data-feature');
    input.checked = feats[key] !== false;
    // When master protection is off, features are moot -> disable visually.
    input.disabled = c.enabled === false;
  });
}

function renderCounts() {
  const data = ui.scope === 'lifetime' ? ui.lifetime : ui.counts;
  let total = 0;
  for (const key of COUNT_KEYS) {
    const n = (data && data[key]) || 0;
    total += n;
    const node = el('c-' + key);
    if (node) node.textContent = String(n);
  }
  el('c-total').textContent = String(total);

  el('tab-session').classList.toggle('is-active', ui.scope === 'session');
  el('tab-lifetime').classList.toggle('is-active', ui.scope === 'lifetime');
}

function renderWhitelist() {
  const list = el('ups-wl-list');
  const empty = el('ups-wl-empty');
  const wl = (ui.config && ui.config.whitelist) || [];

  el('ups-wl-count').textContent = String(wl.length);
  // Clear existing rows.
  while (list.firstChild) list.removeChild(list.firstChild);

  if (!wl.length) {
    empty.style.display = 'block';
    return;
  }
  empty.style.display = 'none';

  for (const host of wl) {
    const li = document.createElement('li');
    li.className = 'ups-wl-item';

    const label = document.createElement('span');
    label.textContent = host;
    label.title = host;

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = '×'; // ×
    remove.title = 'Remove ' + host;
    remove.addEventListener('click', async () => {
      const resp = await send({ action: ACTIONS.REMOVE_WHITELIST, host });
      if (resp && resp.config) ui.config = resp.config;
      renderAll();
    });

    li.appendChild(label);
    li.appendChild(remove);
    list.appendChild(li);
  }
}

function renderAll() {
  renderHeaderBadge();
  renderToggles();
  renderCounts();
  renderWhitelist();
}

/* --------------------------------------------------------------------------
 * Data loading
 * ------------------------------------------------------------------------ */

async function loadState() {
  const state = await send({ action: ACTIONS.GET_STATE });
  ui.config = state.config || ui.config || {};
  ui.counts = state.counts || {};
  ui.lifetime = state.lifetime || {};
  el('ups-version').textContent = 'v' + (ui.config.version || '1.0.0');
}

async function fullRefresh() {
  ui.host = await activeHost();
  el('ups-host').textContent = ui.host || '—';
  await loadState();
  renderAll();
}

// Lightweight refresh of just the live session counts (badge follows in bg).
async function refreshCounts() {
  const state = await send({ action: ACTIONS.GET_STATE });
  if (state && state.counts) ui.counts = state.counts;
  if (state && state.lifetime) ui.lifetime = state.lifetime;
  renderCounts();
}

/* --------------------------------------------------------------------------
 * Wiring
 * ------------------------------------------------------------------------ */

function wire() {
  el('ups-enabled').addEventListener('change', async (e) => {
    const resp = await send({ action: ACTIONS.SET_ENABLED, value: e.target.checked });
    if (resp && resp.config) ui.config = resp.config;
    renderAll();
  });

  el('ups-dev').addEventListener('change', async (e) => {
    const resp = await send({ action: ACTIONS.SET_DEV_MODE, value: e.target.checked });
    if (resp && resp.config) ui.config = resp.config;
    renderAll();
  });

  el('ups-wl-toggle').addEventListener('change', async (e) => {
    if (!ui.host) return;
    const action = e.target.checked ? ACTIONS.ADD_WHITELIST : ACTIONS.REMOVE_WHITELIST;
    const resp = await send({ action, host: ui.host });
    if (resp && resp.config) ui.config = resp.config;
    renderAll();
  });

  document.querySelectorAll('.ups-feature input[data-feature]').forEach((input) => {
    input.addEventListener('change', async (e) => {
      const key = e.target.getAttribute('data-feature');
      const resp = await send({ action: ACTIONS.SET_FEATURE, feature: key, value: e.target.checked });
      if (resp && resp.config) ui.config = resp.config;
      renderToggles();
    });
  });

  el('tab-session').addEventListener('click', () => { ui.scope = 'session'; renderCounts(); });
  el('tab-lifetime').addEventListener('click', () => { ui.scope = 'lifetime'; renderCounts(); });

  el('ups-reset').addEventListener('click', async () => {
    await send({ action: ACTIONS.RESET_COUNTS });
    await refreshCounts();
  });

  // Whitelist add (button + Enter key).
  const addHost = async () => {
    const input = el('ups-wl-input');
    const host = normalizeHost(input.value);
    if (!host) return;
    const resp = await send({ action: ACTIONS.ADD_WHITELIST, host });
    if (resp && resp.config) ui.config = resp.config;
    input.value = '';
    renderAll();
  };
  el('ups-wl-add-btn').addEventListener('click', addHost);
  el('ups-wl-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); addHost(); }
  });
}

/* --------------------------------------------------------------------------
 * Bootstrap
 * ------------------------------------------------------------------------ */

document.addEventListener('DOMContentLoaded', async () => {
  wire();
  await fullRefresh();
  // Live-update session counts while the popup stays open.
  ui.refreshTimer = setInterval(refreshCounts, 1000);
});

window.addEventListener('unload', () => {
  if (ui.refreshTimer) clearInterval(ui.refreshTimer);
});
