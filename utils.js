/*
 * utils.js
 * =========================================================================
 * Universal Popunder Shield — Shared utilities & configuration.
 *
 * This file is intentionally environment-agnostic. It is loaded in THREE
 * different contexts:
 *
 *   1. The service worker  (background.js)  -> global `self`
 *   2. The isolated content script (content.js) -> has chrome.* APIs
 *   3. The MAIN world (inject.js + guard modules) -> NO chrome.* APIs
 *
 * Because the MAIN world has no access to chrome.*, this file must never
 * touch chrome.* at import time. It only exposes pure helpers, constants
 * and the default configuration. Everything is attached to a single global
 * namespace object: `UPS_UTILS`.
 *
 * Phase 1 establishes the full contract used by every later phase so that
 * we never have to break compatibility later.
 * =========================================================================
 */

(function (root) {
  'use strict';

  // Avoid double-initialization if injected more than once.
  if (root.UPS_UTILS && root.UPS_UTILS.__ready) {
    return;
  }

  /* ----------------------------------------------------------------------
   * Constants
   * -------------------------------------------------------------------- */

  const VERSION = '1.0.0';

  // Storage key used by chrome.storage.sync (managed by background/popup).
  const STORAGE_KEY = 'ups_settings_v1';

  // Message channel identifier used between MAIN world <-> content <-> bg.
  const BRIDGE_ID = 'UPS_BRIDGE';

  // Categories of blocked events. Kept centralized so counters, badges and
  // logs all agree on the exact same set of keys.
  const BLOCK_TYPES = Object.freeze({
    POPUP: 'popup',
    REDIRECT: 'redirect',
    CLICKUNDER: 'clickunder',
    IFRAME: 'iframe',
    SCRIPT: 'script',
    NAVIGATION: 'navigation',
    NETWORK: 'network'
  });

  // Message action names exchanged across the bridge.
  const ACTIONS = Object.freeze({
    GET_CONFIG: 'ups:getConfig',
    CONFIG: 'ups:config',
    REPORT_BLOCK: 'ups:reportBlock',
    CONFIG_UPDATED: 'ups:configUpdated',
    GET_STATE: 'ups:getState',
    STATE: 'ups:state',
    SET_ENABLED: 'ups:setEnabled',
    SET_DEV_MODE: 'ups:setDevMode',
    SET_FEATURE: 'ups:setFeature',
    ADD_WHITELIST: 'ups:addWhitelist',
    REMOVE_WHITELIST: 'ups:removeWhitelist',
    RESET_COUNTS: 'ups:resetCounts'
  });

  /* ----------------------------------------------------------------------
   * Default configuration
   * -------------------------------------------------------------------- */

  // The initial network blacklist. Entries are matched against a hostname.
  // A leading "*." means "this domain and all subdomains". Strings without a
  // wildcard are matched as a suffix (domain or subdomain) to be resilient.
  const DEFAULT_BLACKLIST = Object.freeze([
    'crmared.com',
    'crmkt.livejasmin.com',
    'jsmsat.com',
    '2c0fe270d2.com'
  ]);

  // Regex sources (kept as strings so they can be serialized via storage).
  // These target common popunder / hashed-domain patterns. They are applied
  // to the full URL string.
  const DEFAULT_BLACKLIST_REGEX = Object.freeze([
    // Hashed domains: long hex-looking label + common ad TLDs.
    '^https?://([a-z0-9]{8,}\\.)?[a-f0-9]{6,}\\.(com|net|xyz|top|club|online|site)\\b',
    // Classic popunder script filenames.
    '/(pop(under|up)?|clickunder|nativeads?|adblock(er)?bypass)[^/]*\\.js(\\?|$)',
    // "smart" ad routers frequently used by popunder networks.
    '\\b(smartlink|adserv(e|er)?|ad-?delivery|trafficjunky|propellerads)\\b'
  ]);

  const DEFAULT_CONFIG = Object.freeze({
    version: VERSION,
    enabled: true,           // Master on/off switch.
    devMode: false,          // Verbose console logging when true.
    whitelist: [],           // Array of hostnames where protection is off.
    blacklist: DEFAULT_BLACKLIST.slice(),
    blacklistRegex: DEFAULT_BLACKLIST_REGEX.slice(),
    // Per-feature toggles. All default ON. Future phases read these.
    features: {
      popup: true,
      redirect: true,
      click: true,
      mutation: true,
      navigation: true,
      network: true
    }
  });

  /* ----------------------------------------------------------------------
   * Pure helpers (safe in every context)
   * -------------------------------------------------------------------- */

  /**
   * Extract a hostname from an arbitrary URL-ish string. Returns '' on
   * failure. Never throws.
   */
  function hostnameOf(url) {
    if (!url || typeof url !== 'string') return '';
    try {
      // about:blank and data: frames report location like "about:blank".
      if (url.startsWith('about:') || url.startsWith('blob:') || url.startsWith('data:')) {
        return '';
      }
      return new URL(url, root.location ? root.location.href : undefined).hostname || '';
    } catch (_e) {
      return '';
    }
  }

  /**
   * Normalize a hostname for comparison (lowercase, strip leading "www.").
   */
  function normalizeHost(host) {
    if (!host) return '';
    host = String(host).toLowerCase().trim();
    return host.startsWith('www.') ? host.slice(4) : host;
  }

  /**
   * Does `host` fall under a blacklist entry? Handles:
   *   - exact match
   *   - subdomain match (foo.example.com matches example.com)
   *   - explicit wildcard "*.example.com"
   */
  function hostMatchesEntry(host, entry) {
    host = normalizeHost(host);
    entry = normalizeHost(entry);
    if (!host || !entry) return false;

    if (entry.startsWith('*.')) {
      const base = entry.slice(2);
      return host === base || host.endsWith('.' + base);
    }
    return host === entry || host.endsWith('.' + entry);
  }

  /**
   * Is a URL blocked by the given config (either literal blacklist or the
   * compiled regex list)? Returns { blocked, reason }.
   *
   * PHASE 9 performance notes
   * -------------------------
   * This is one of the hottest functions in the extension: guards call it on
   * every window.open, every navigation, every fetch/XHR/beacon, and for every
   * injected <script>/<iframe> the mutation guard inspects. Two caches keep it
   * cheap:
   *
   *   1. Regex compile cache (_regexCache): each pattern string is compiled to
   *      a RegExp exactly once and reused, instead of `new RegExp(src)` on every
   *      call. Recompiling was previously the dominant cost.
   *
   *   2. Result memo (_resultCache): a bounded map keyed by URL string caches
   *      the {blocked, reason} verdict. It is invalidated automatically when the
   *      config object identity or its list lengths change (a new config is a
   *      new object after every saveConfig -> broadcast), so stale verdicts are
   *      impossible in practice.
   */

  // pattern-source -> compiled RegExp | null (null = malformed, skip)
  const _regexCache = new Map();

  function _compileRegex(src) {
    if (_regexCache.has(src)) return _regexCache.get(src);
    let re = null;
    try { re = new RegExp(src, 'i'); }
    catch (_e) { re = null; }
    _regexCache.set(src, re);
    return re;
  }

  // Bounded verdict memo, tied to the config it was computed against.
  const RESULT_CACHE_MAX = 500;
  let _resultCache = new Map();
  let _resultCacheSig = '';

  function _configSignature(config) {
    // Cheap identity/shape signature. New config objects (post-save) and any
    // list-size change bust the cache without deep comparison.
    const bl = config.blacklist ? config.blacklist.length : 0;
    const rx = config.blacklistRegex ? config.blacklistRegex.length : 0;
    return bl + ':' + rx + ':' + (config.__sig || '');
  }

  function isUrlBlocked(url, config) {
    if (!url || !config) return { blocked: false, reason: '' };

    // Memo lookup (busted when config shape changes).
    const sig = _configSignature(config);
    if (sig !== _resultCacheSig) {
      _resultCache = new Map();
      _resultCacheSig = sig;
    }
    const cached = _resultCache.get(url);
    if (cached !== undefined) return cached;

    let result = { blocked: false, reason: '' };

    const host = hostnameOf(url);
    if (host) {
      const list = config.blacklist || [];
      for (let i = 0; i < list.length; i++) {
        if (hostMatchesEntry(host, list[i])) {
          result = { blocked: true, reason: 'blacklist:' + list[i] };
          break;
        }
      }
    }

    if (!result.blocked) {
      const rlist = config.blacklistRegex || [];
      for (let i = 0; i < rlist.length; i++) {
        const re = _compileRegex(rlist[i]);
        if (re && re.test(url)) {
          result = { blocked: true, reason: 'regex:' + rlist[i] };
          break;
        }
      }
    }

    // Store in the bounded memo (simple size cap: clear when full).
    if (_resultCache.size >= RESULT_CACHE_MAX) _resultCache.clear();
    _resultCache.set(url, result);
    return result;
  }

  /**
   * Is the current host whitelisted (protection disabled) in `config`?
   */
  function isHostWhitelisted(host, config) {
    if (!config || !Array.isArray(config.whitelist)) return false;
    host = normalizeHost(host);
    return config.whitelist.some((w) => hostMatchesEntry(host, w));
  }

  /**
   * Merge a stored (possibly partial / older) config onto the defaults so
   * new fields always exist. Never mutates inputs.
   */
  function mergeConfig(stored) {
    const base = deepClone(DEFAULT_CONFIG);
    if (!stored || typeof stored !== 'object') return base;

    const out = base;
    if (typeof stored.enabled === 'boolean') out.enabled = stored.enabled;
    if (typeof stored.devMode === 'boolean') out.devMode = stored.devMode;
    if (Array.isArray(stored.whitelist)) out.whitelist = stored.whitelist.slice();
    if (Array.isArray(stored.blacklist)) out.blacklist = stored.blacklist.slice();
    if (Array.isArray(stored.blacklistRegex)) out.blacklistRegex = stored.blacklistRegex.slice();
    if (stored.features && typeof stored.features === 'object') {
      out.features = Object.assign({}, base.features, stored.features);
    }
    out.version = VERSION;
    // PHASE 9: stamp a lightweight content signature of the block lists so the
    // isUrlBlocked() result cache invalidates whenever the lists change even if
    // their lengths stay the same (e.g. one entry edited). Non-enumerable so it
    // never leaks into storage / JSON round-trips.
    try {
      const sig = (out.blacklist || []).join(',') + '|' + (out.blacklistRegex || []).join(',');
      Object.defineProperty(out, '__sig', { value: sig, enumerable: false, configurable: true });
    } catch (_e) { /* ignore */ }
    return out;
  }

  /**
   * Structured deep clone that works everywhere (no structuredClone reliance).
   */
  function deepClone(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  /**
   * Build an empty counts object keyed by every BLOCK_TYPE.
   */
  function emptyCounts() {
    const c = {};
    for (const k of Object.values(BLOCK_TYPES)) c[k] = 0;
    return c;
  }

  /**
   * Sum a counts object into a single total.
   */
  function totalCount(counts) {
    if (!counts) return 0;
    let t = 0;
    for (const k of Object.values(BLOCK_TYPES)) t += counts[k] | 0;
    return t;
  }

  /* ----------------------------------------------------------------------
   * Logger factory  (PHASE 8 — structured dev diagnostics)
   * ----------------------------------------------------------------------
   * Design goals:
   *   - Zero cost when devMode is OFF (every method short-circuits before it
   *     touches console). This keeps hot paths in the guards free of logging
   *     overhead in normal use.
   *   - Rich, readable output when devMode is ON: color-coded, per-block-type
   *     grouped entries with a timestamp, host, and a formatted key/value view
   *     of the detail object, plus an optional stack trace to find the origin.
   *   - Backward compatible: info(...args), warn(...args), block(type, detail)
   *     keep their exact signatures so no guard module needs changes. New
   *     debug(...) and group(title, fn) helpers are purely additive.
   *   - Defensive: console.group can throw in exotic sandboxes; every path
   *     degrades to a flat console.warn instead of breaking the page.
   * -------------------------------------------------------------------- */

  const STYLE = {
    tag: 'background:#7c3aed;color:#fff;padding:1px 6px;border-radius:3px;font-weight:bold;',
    ok: 'color:#16a34a;font-weight:bold;',
    warn: 'color:#d97706;font-weight:bold;',
    block: 'color:#dc2626;font-weight:bold;',
    debug: 'color:#38bdf8;',
    key: 'color:#94a3b8;',
    val: 'color:#e2e8f0;font-weight:600;',
    dim: 'color:#6b7280;'
  };

  // Per-block-type accent color so different threats are visually distinct
  // in the console. Falls back to the generic block red.
  const BLOCK_COLORS = Object.freeze({
    popup: '#dc2626',
    redirect: '#ea580c',
    clickunder: '#d946ef',
    iframe: '#0891b2',
    script: '#ca8a04',
    navigation: '#7c3aed',
    network: '#2563eb'
  });

  // Shared session-level counters so dev-mode output can show a running tally
  // per block type across all modules in this frame.
  const _sessionBlocks = Object.create(null);

  function _ts() {
    try {
      const d = new Date();
      const p = (n, w) => String(n).padStart(w || 2, '0');
      return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds()) +
             '.' + p(d.getMilliseconds(), 3);
    } catch (_e) { return ''; }
  }

  function _host() {
    try { return (root.location && root.location.hostname) || '(frame)'; }
    catch (_e) { return '(frame)'; }
  }

  // Render a detail object as aligned key/value console lines. Non-object
  // details are printed as a single value line.
  function _printDetail(detail) {
    if (detail === undefined || detail === null) return;
    if (typeof detail !== 'object') {
      console.log('%cvalue%c %c' + String(detail), STYLE.key, '', STYLE.val);
      return;
    }
    let keys = [];
    try { keys = Object.keys(detail); } catch (_e) { keys = []; }
    if (!keys.length) { console.log('%cdetail%c', STYLE.key, '', detail); return; }
    for (const k of keys) {
      let v = detail[k];
      if (typeof v === 'object' && v !== null) {
        console.log('%c' + k + '%c', STYLE.key, '', v);
      } else {
        console.log('%c' + k + ': %c' + String(v), STYLE.key, STYLE.val);
      }
    }
  }

  /**
   * Create a logger bound to a module name. All output is gated on devMode,
   * which is read lazily through the provided getter so toggling it at
   * runtime takes effect immediately.
   *
   * @param {string} moduleName
   * @param {() => boolean} isDevMode
   */
  function createLogger(moduleName, isDevMode) {
    const enabled = () => {
      try { return !!isDevMode(); } catch (_e) { return false; }
    };
    const prefix = ['%cUPS%c ' + moduleName, STYLE.tag, STYLE.dim];

    return {
      info(...args) {
        if (!enabled()) return;
        console.log(...prefix, ...args);
      },

      debug(...args) {
        if (!enabled()) return;
        console.log('%cUPS%c ' + moduleName + ' %cdebug', STYLE.tag, STYLE.dim, STYLE.debug, ...args);
      },

      warn(...args) {
        if (!enabled()) return;
        console.warn(...prefix, ...args);
      },

      /**
       * Structured block report. `type` is one of BLOCK_TYPES; `detail` is an
       * arbitrary (cloneable) object describing the event. Output is a single
       * collapsed group so the console stays scannable even under heavy load.
       */
      block(type, detail) {
        if (!enabled()) return;

        // Running tally (kept even if the group render below fails).
        _sessionBlocks[type] = (_sessionBlocks[type] | 0) + 1;
        const n = _sessionBlocks[type];
        const color = BLOCK_COLORS[type] || '#dc2626';
        const accent = 'color:' + color + ';font-weight:bold;';

        try {
          console.groupCollapsed(
            '%cUPS%c %cBLOCKED%c %c' + type + '%c #' + n + ' %c' + moduleName,
            STYLE.tag, '',
            accent, '',
            accent, '',
            STYLE.dim
          );
          console.log('%ctime: %c' + _ts(), STYLE.key, STYLE.val);
          console.log('%chost: %c' + _host(), STYLE.key, STYLE.val);
          console.log('%cmodule: %c' + moduleName, STYLE.key, STYLE.val);
          _printDetail(detail);
          // Only trace for the higher-signal threat types to reduce noise.
          if (type === 'popup' || type === 'redirect' || type === 'clickunder') {
            try { console.trace('origin'); } catch (_e) {}
          }
          console.groupEnd();
        } catch (_e) {
          // console.group can throw in exotic sandboxes; degrade gracefully.
          try { console.warn('UPS BLOCKED', type, '#' + n, moduleName, detail); }
          catch (_e2) { /* give up silently */ }
        }
      },

      /**
       * Run `fn` inside a collapsed console group titled `title`. Additive
       * helper for multi-line diagnostics; no-op when devMode is OFF or when
       * console grouping is unavailable.
       * @param {string} title
       * @param {() => void} fn
       */
      group(title, fn) {
        if (!enabled()) { return; }
        if (typeof fn !== 'function') return;
        try {
          console.groupCollapsed('%cUPS%c ' + moduleName + ' %c' + title, STYLE.tag, STYLE.dim, STYLE.ok);
          try { fn(); } finally { console.groupEnd(); }
        } catch (_e) {
          try { fn(); } catch (_e2) { /* ignore */ }
        }
      },

      /** Snapshot of this frame's per-type block tally (dev diagnostics). */
      tally() {
        return Object.assign(Object.create(null), _sessionBlocks);
      }
    };
  }

  /* ----------------------------------------------------------------------
   * Export
   * -------------------------------------------------------------------- */

  root.UPS_UTILS = {
    __ready: true,
    VERSION,
    STORAGE_KEY,
    BRIDGE_ID,
    BLOCK_TYPES,
    ACTIONS,
    DEFAULT_CONFIG,
    DEFAULT_BLACKLIST,
    DEFAULT_BLACKLIST_REGEX,
    // helpers
    hostnameOf,
    normalizeHost,
    hostMatchesEntry,
    isUrlBlocked,
    isHostWhitelisted,
    mergeConfig,
    deepClone,
    emptyCounts,
    totalCount,
    createLogger
  };
})(typeof self !== 'undefined' ? self : this);
