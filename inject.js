/*
 * inject.js  (MAIN world orchestrator — runs LAST of the injected modules)
 * =========================================================================
 * Universal Popunder Shield — MAIN world runtime.
 *
 * Loaded into the page's own JavaScript context so it can override native
 * APIs (window.open, location, history, ...). It creates a single shared
 * runtime object `window.UPS` that every guard module registers with and
 * reads from.
 *
 * Guard modules (popupBlocker.js, redirectEngine.js, ...) are injected
 * BEFORE this file. They must NOT auto-run; instead each calls
 * `UPS.register(name, initFn)` so this orchestrator can:
 *
 *   - decide whether protection is active for this frame (enabled +
 *     not whitelisted + feature toggle on),
 *   - initialize them in a defined order,
 *   - re-evaluate when the config changes at runtime.
 *
 * Because guard files may load in any order relative to each other, we use a
 * pending-registration queue: if a module registers before UPS exists, it
 * pushes into `window.__UPS_PENDING__`; this file drains that queue.
 * =========================================================================
 */

(function (win) {
  'use strict';

  if (win.UPS && win.UPS.__ready) return; // idempotent

  const U = win.UPS_UTILS;
  const boot = win.__UPS_BOOTSTRAP__ || {};
  const BRIDGE_ID = boot.bridgeId || (U && U.BRIDGE_ID) || 'UPS_BRIDGE';

  // Fallback config if utils/bootstrap somehow missing (extreme edge case).
  const fallbackConfig = (U && U.DEFAULT_CONFIG)
    ? U.deepClone(U.DEFAULT_CONFIG)
    : { enabled: true, devMode: false, whitelist: [], blacklist: [], blacklistRegex: [], features: {} };

  /* --------------------------------------------------------------------
   * Runtime state
   * ------------------------------------------------------------------ */

  const state = {
    config: boot.config ? (U ? U.mergeConfig(boot.config) : boot.config) : fallbackConfig,
    host: '',
    active: false,          // is protection currently applied in this frame?
    initialized: false,
    // Timestamp (ms, performance.now) of the last TRUSTED user gesture.
    // Shared across guards so popup/redirect/click modules agree on what
    // counts as "user initiated". Updated by a capture-phase listener below
    // and (in Phase 4) by clickProtection.
    lastGestureAt: 0
  };

  // How long after a real user gesture a navigation/popup is considered
  // user-initiated (and therefore allowed). Popunder scripts typically fire
  // well outside this window, or on synthetic events.
  const GESTURE_TRUST_MS = 1000;

  try { state.host = win.location ? win.location.hostname : ''; } catch (_e) { state.host = ''; }

  /* --------------------------------------------------------------------
   * Logger (dev-mode gated, reads live config)
   * ------------------------------------------------------------------ */

  const makeLogger = (name) =>
    (U ? U.createLogger(name, () => state.config && state.config.devMode)
       : { info() {}, warn() {}, block() {} });

  const log = makeLogger('core');

  /* --------------------------------------------------------------------
   * Block reporting -> content bridge -> service worker
   * ------------------------------------------------------------------ */

  function reportBlock(type, detail) {
    try {
      win.postMessage(
        { source: BRIDGE_ID, action: 'ups:reportBlock', type, detail: safeDetail(detail) },
        '*'
      );
    } catch (_e) { /* ignore */ }
  }

  // Ensure detail is postMessage-cloneable (strip DOM nodes/functions).
  function safeDetail(detail) {
    if (detail == null) return detail;
    const t = typeof detail;
    if (t === 'string' || t === 'number' || t === 'boolean') return detail;
    try {
      if (detail instanceof win.Element) {
        return detail.tagName + (detail.src ? ('[' + detail.src + ']') : '');
      }
    } catch (_e) { /* not an element */ }
    try {
      return JSON.parse(JSON.stringify(detail));
    } catch (_e) {
      return String(detail);
    }
  }

  /* --------------------------------------------------------------------
   * Feature gating helpers
   * ------------------------------------------------------------------ */

  function computeActive(config) {
    if (!config || !config.enabled) return false;
    if (U && U.isHostWhitelisted(state.host, config)) return false;
    return true;
  }

  function featureEnabled(name) {
    const f = state.config && state.config.features;
    // Missing toggle defaults to ON so new modules work before config migrates.
    return !f || f[name] !== false;
  }

  /* --------------------------------------------------------------------
   * Shared user-gesture tracking
   * ------------------------------------------------------------------ */

  function now() {
    try { return win.performance && win.performance.now ? win.performance.now() : Date.now(); }
    catch (_e) { return Date.now(); }
  }

  /** Record a trusted user gesture (called by our listeners / other guards). */
  function noteGesture(isTrusted) {
    if (isTrusted !== false) state.lastGestureAt = now();
  }

  /** Was there a trusted user gesture within the trust window? */
  function hadRecentGesture(windowMs) {
    const w = typeof windowMs === 'number' ? windowMs : GESTURE_TRUST_MS;
    return (now() - state.lastGestureAt) <= w;
  }

  // Capture-phase listeners record genuine user input as early as possible.
  // These are passive and never block anything; they only timestamp trust.
  (function installGestureListeners() {
    const mark = (e) => { try { if (e && e.isTrusted) noteGesture(true); } catch (_e) {} };
    const opts = { capture: true, passive: true };
    try {
      win.addEventListener('pointerdown', mark, opts);
      win.addEventListener('mousedown', mark, opts);
      win.addEventListener('touchstart', mark, opts);
      win.addEventListener('keydown', mark, opts);
      win.addEventListener('click', mark, opts);
    } catch (_e) { /* ignore */ }
  })();

  /* --------------------------------------------------------------------
   * Module registry
   * ------------------------------------------------------------------ */

  // name -> { init, feature, instance, started }
  const modules = new Map();

  /**
   * Register a guard module.
   * @param {string} name        unique id
   * @param {object} spec
   * @param {string} spec.feature feature toggle key (utils features.*)
   * @param {(ctx) => object|void} spec.init  called once when protection is
   *        active + feature enabled. Receives a context object. May return an
   *        instance with an optional `.disable()` method for teardown.
   */
  function register(name, spec) {
    if (modules.has(name)) return;
    modules.set(name, {
      init: spec && typeof spec.init === 'function' ? spec.init : null,
      feature: spec && spec.feature ? spec.feature : name,
      instance: null,
      started: false
    });
    // If we are already initialized, try to start the newcomer immediately.
    if (state.initialized) startModule(name);
  }

  function makeContext(name) {
    return {
      name,
      win,
      U,
      log: makeLogger(name),
      reportBlock,
      getConfig: () => state.config,
      isActive: () => state.active,
      featureEnabled,
      // Shared gesture API for popup/redirect/click coordination.
      noteGesture,
      hadRecentGesture,
      gestureTrustMs: GESTURE_TRUST_MS
    };
  }

  function startModule(name) {
    const m = modules.get(name);
    if (!m || m.started || !m.init) return;
    if (!state.active) return;
    if (!featureEnabled(m.feature)) return;
    try {
      m.instance = m.init(makeContext(name)) || null;
      m.started = true;
      log.info('module started:', name);
    } catch (e) {
      log.warn('module failed to start:', name, e);
    }
  }

  function stopModule(name) {
    const m = modules.get(name);
    if (!m || !m.started) return;
    try {
      if (m.instance && typeof m.instance.disable === 'function') {
        m.instance.disable();
      }
    } catch (_e) { /* ignore */ }
    m.instance = null;
    m.started = false;
    log.info('module stopped:', name);
  }

  function startAll() {
    for (const name of modules.keys()) startModule(name);
  }

  /* --------------------------------------------------------------------
   * Config lifecycle
   * ------------------------------------------------------------------ */

  function applyConfig(newConfig) {
    state.config = U ? U.mergeConfig(newConfig) : (newConfig || fallbackConfig);
    const nowActive = computeActive(state.config);
    const wasActive = state.active;
    state.active = nowActive;

    if (nowActive && !wasActive) {
      log.info('protection ENABLED for', state.host || '(frame)');
      startAll();
    } else if (!nowActive && wasActive) {
      log.info('protection DISABLED for', state.host || '(frame)');
      for (const name of modules.keys()) stopModule(name);
    } else if (nowActive) {
      // Still active: honor per-feature toggle changes.
      for (const [name, m] of modules) {
        const want = featureEnabled(m.feature);
        if (want && !m.started) startModule(name);
        else if (!want && m.started) stopModule(name);
      }
    }
  }

  // Listen for config pushes relayed by the content script.
  win.addEventListener('message', (event) => {
    if (event.source !== win) return;
    const data = event.data;
    if (!data || data.source !== BRIDGE_ID) return;
    if (data.action === 'ups:configUpdated') {
      applyConfig(data.config);
    }
  }, false);

  /* --------------------------------------------------------------------
   * Public runtime
   * ------------------------------------------------------------------ */

  win.UPS = {
    __ready: true,
    version: (U && U.VERSION) || '1.0.0',
    state,
    register,
    reportBlock,
    featureEnabled,
    makeLogger,
    noteGesture,
    hadRecentGesture,
    getConfig: () => state.config,
    isActive: () => state.active
  };

  /* --------------------------------------------------------------------
   * Drain any modules that registered before UPS existed.
   * ------------------------------------------------------------------ */

  if (Array.isArray(win.__UPS_PENDING__)) {
    for (const entry of win.__UPS_PENDING__) {
      try { register(entry.name, entry.spec); } catch (_e) { /* ignore */ }
    }
    win.__UPS_PENDING__.length = 0;
  }

  /* --------------------------------------------------------------------
   * Initialize.
   * ------------------------------------------------------------------ */

  // Dev-mode startup banner: a single collapsed group summarizing what the
  // shield sees for this frame. No-op when devMode is off or console grouping
  // is unavailable (the group() helper degrades gracefully).
  function logStartupBanner() {
    if (!log.group) return;
    log.group('startup summary', () => {
      const cfg = state.config || {};
      const feats = cfg.features || {};
      const on = Object.keys(feats).filter((k) => feats[k] !== false);
      log.info('host        :', state.host || '(frame)');
      log.info('top frame   :', (function () { try { return win.top === win.self; } catch (_e) { return '(cross-origin)'; } })());
      log.info('active      :', state.active);
      log.info('enabled     :', cfg.enabled !== false);
      log.info('whitelisted :', !!(U && U.isHostWhitelisted(state.host, cfg)));
      log.info('features on :', on.join(', ') || '(none)');
      log.info('modules     :', Array.from(modules.keys()).join(', ') || '(none registered yet)');
      log.info('blacklist   :', (cfg.blacklist || []).length + ' hosts, ' +
        (cfg.blacklistRegex || []).length + ' patterns');
      log.info('version     :', (U && U.VERSION) || '1.0.0');
    });
  }

  state.active = computeActive(state.config);
  state.initialized = true;
  if (state.active) {
    log.info('Universal Popunder Shield active. host=', state.host || '(frame)');
    logStartupBanner();
    startAll();
  } else {
    log.info('Universal Popunder Shield idle (disabled or whitelisted).');
    logStartupBanner();
  }
})(window);
