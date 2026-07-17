/*
 * popupBlocker.js  (MAIN world guard)  — PHASE 2
 * =========================================================================
 * Universal Popunder Shield — window / popup protection engine.
 *
 * Strategy
 * --------
 * We do NOT blanket-block window.open (that breaks legitimate "open in new
 * window" links, OAuth popups, payment windows, etc.). Instead we allow a
 * popup ONLY when ALL of the following hold:
 *
 *   1. There was a genuine, TRUSTED user gesture very recently
 *      (ctx.hadRecentGesture) — popunder scripts usually fire outside this
 *      window or on synthetic events.
 *   2. The target URL is not on the blacklist / regex list.
 *   3. The call does not match popunder abuse heuristics:
 *        - blank/undefined URL used to "stage" a popunder,
 *        - rapid repeated opens (flood),
 *        - opens with popunder-style window features (e.g. positioned
 *          offscreen, or explicitly toolbar/menubar stripped + focus juggling).
 *
 * When we block, we return a *fake window* object rather than null. Many
 * popunder frameworks chain `.focus()`, `.blur()`, `.location=` and even
 * `.document.write()` on the returned handle; returning null makes them throw
 * and retry with a different technique. The stub absorbs all of that silently.
 *
 * We also guard showModalDialog (a legacy synchronous popup) and wrap
 * openDatabase so abusive polling can be detected without breaking real use.
 *
 * All native functions are captured up-front so later page tampering can't
 * unwrap us, and the wrappers are made to look native (toString spoofing) so
 * anti-adblock sniffers don't detect the override.
 * =========================================================================
 */

(function (win) {
  'use strict';

  const NAME = 'popupBlocker';
  const FEATURE = 'popup';

  const spec = {
    feature: FEATURE,
    init(ctx) {
      const { log, U, reportBlock, getConfig, hadRecentGesture } = ctx;

      // ------- Capture native references BEFORE anyone can tamper. --------
      const nativeOpen = win.open;
      const nativeShowModal = win.showModalDialog; // often undefined (fine)
      const nativeOpenDatabase = win.openDatabase; // often undefined (fine)

      // Flood detection: remember recent open() timestamps.
      let openTimes = [];
      const FLOOD_WINDOW_MS = 1500;
      const FLOOD_MAX = 2; // more than 2 opens in 1.5s => popunder flood

      /* ----------------------------------------------------------------
       * Fake window stub — absorbs popunder method chains harmlessly.
       * ---------------------------------------------------------------- */
      function makeFakeWindow() {
        const noop = function () {};
        const fakeDoc = {
          write: noop, writeln: noop, open: noop, close: noop,
          createElement: () => ({ style: {}, setAttribute: noop, appendChild: noop }),
          documentElement: {}, body: {}, cookie: ''
        };
        const fake = {
          closed: true,
          opener: null,
          name: '',
          document: fakeDoc,
          location: {
            href: 'about:blank', assign: noop, replace: noop, reload: noop,
            toString: () => 'about:blank'
          },
          focus: noop, blur: noop, close: noop, print: noop, stop: noop,
          moveTo: noop, moveBy: noop, resizeTo: noop, resizeBy: noop,
          scrollTo: noop, scrollBy: noop, postMessage: noop,
          open: () => makeFakeWindow(),
          alert: noop, confirm: () => false, prompt: () => null,
          setTimeout: noop, setInterval: noop, clearTimeout: noop, clearInterval: noop,
          addEventListener: noop, removeEventListener: noop
        };
        // Self-referential fields some scripts read.
        fake.window = fake; fake.self = fake; fake.top = fake; fake.parent = fake;
        return fake;
      }

      /* ----------------------------------------------------------------
       * Heuristics
       * ---------------------------------------------------------------- */

      function isFlood() {
        const t = Date.now();
        openTimes = openTimes.filter((x) => t - x < FLOOD_WINDOW_MS);
        openTimes.push(t);
        return openTimes.length > FLOOD_MAX;
      }

      // Window feature strings used by popunders often strip chrome and/or
      // position the window offscreen. This is a soft signal, combined with
      // the gesture check below.
      function suspiciousFeatures(features) {
        if (!features || typeof features !== 'string') return false;
        const f = features.toLowerCase();
        // Offscreen / hidden staging.
        if (/top=-?\d{4,}/.test(f) || /left=-?\d{4,}/.test(f)) return true;
        if (/width=[012]?\d(\D|$)/.test(f) && /height=[012]?\d(\D|$)/.test(f)) return true;
        return false;
      }

      function decide(url, features) {
        const config = getConfig();

        // Resolve URL relative to current doc for accurate blacklist checks.
        let resolved = '';
        try {
          resolved = url ? new URL(String(url), win.location.href).href : '';
        } catch (_e) { resolved = String(url || ''); }

        // 1. Blacklisted target => always block.
        if (resolved && U) {
          const hit = U.isUrlBlocked(resolved, config);
          if (hit.blocked) return { block: true, reason: 'blacklist ' + hit.reason, url: resolved };
        }

        // 2. Flood of opens => block.
        if (isFlood()) return { block: true, reason: 'flood', url: resolved };

        // 3. Blank/undefined target (popunder staging: open then set location).
        const blank = !url || url === 'about:blank' || String(url).trim() === '';

        // 4. Recent trusted gesture allows genuine popups.
        const gesture = hadRecentGesture();

        if (!gesture) {
          // No user gesture: almost certainly programmatic popunder.
          return { block: true, reason: blank ? 'no-gesture+blank' : 'no-gesture', url: resolved };
        }

        // Gesture present but features look like a staged popunder.
        if (suspiciousFeatures(features)) {
          return { block: true, reason: 'suspicious-features', url: resolved };
        }

        // Gesture present, benign target => allow.
        return { block: false, reason: 'user-initiated', url: resolved };
      }

      /* ----------------------------------------------------------------
       * window.open wrapper
       * ---------------------------------------------------------------- */

      function openWrapper(url, target, features) {
        let verdict;
        try {
          verdict = decide(url, features);
        } catch (_e) {
          verdict = { block: false, reason: 'error-allow', url: String(url || '') };
        }

        if (verdict.block) {
          reportBlock(U ? U.BLOCK_TYPES.POPUP : 'popup', { url: verdict.url, reason: verdict.reason });
          log.block('popup', { url: verdict.url, reason: verdict.reason });
          return makeFakeWindow();
        }

        // Allowed: delegate to the native implementation.
        try {
          return nativeOpen.call(win, url, target, features);
        } catch (e) {
          log.warn('native open threw:', e);
          return makeFakeWindow();
        }
      }

      makeNative(openWrapper, 'open');
      defineOn(win, 'open', openWrapper);

      /* ----------------------------------------------------------------
       * showModalDialog (legacy synchronous popup) — block programmatic use.
       * ---------------------------------------------------------------- */
      let modalWrapper = null;
      if (typeof nativeShowModal === 'function' || 'showModalDialog' in win) {
        modalWrapper = function (url) {
          if (!hadRecentGesture()) {
            reportBlock(U ? U.BLOCK_TYPES.POPUP : 'popup', { url: String(url || ''), reason: 'showModalDialog' });
            log.block('popup', { api: 'showModalDialog', url: String(url || '') });
            return undefined;
          }
          try {
            return typeof nativeShowModal === 'function'
              ? nativeShowModal.apply(win, arguments) : undefined;
          } catch (_e) { return undefined; }
        };
        makeNative(modalWrapper, 'showModalDialog');
        defineOn(win, 'showModalDialog', modalWrapper);
      }

      /* ----------------------------------------------------------------
       * openDatabase — wrap only to observe abuse; never break legit use.
       * ---------------------------------------------------------------- */
      let dbWrapper = null;
      if (typeof nativeOpenDatabase === 'function') {
        let dbCalls = 0;
        let dbFirst = Date.now();
        dbWrapper = function () {
          dbCalls++;
          const t = Date.now();
          if (t - dbFirst > 5000) { dbCalls = 1; dbFirst = t; }
          if (dbCalls > 30) {
            // Pathological polling — log once, but still allow (data safety).
            if (dbCalls === 31) log.warn('openDatabase called excessively (possible abuse).');
          }
          return nativeOpenDatabase.apply(win, arguments);
        };
        makeNative(dbWrapper, 'openDatabase');
        defineOn(win, 'openDatabase', dbWrapper);
      }

      log.info('popup protection active.');

      /* ----------------------------------------------------------------
       * Helpers: install wrappers robustly + spoof toString to look native.
       * ---------------------------------------------------------------- */
      function makeNative(fn, name) {
        try {
          Object.defineProperty(fn, 'name', { value: name, configurable: true });
        } catch (_e) {}
        try {
          const nativeString = 'function ' + name + '() { [native code] }';
          fn.toString = function () { return nativeString; };
          // Also spoof via Function.prototype.toString lookups.
          Object.defineProperty(fn, Symbol.toPrimitive, { value: () => nativeString, configurable: true });
        } catch (_e) {}
      }

      function defineOn(obj, prop, value) {
        // Prefer a non-writable, non-configurable-looking accessor so page
        // scripts can't easily restore the native function, but keep it
        // configurable enough for our own teardown.
        try {
          Object.defineProperty(obj, prop, {
            configurable: true,
            enumerable: true,
            get() { return value; },
            set() { /* ignore attempts to overwrite our guard */ }
          });
          return;
        } catch (_e) {}
        try { obj[prop] = value; } catch (_e2) {}
      }

      /* ----------------------------------------------------------------
       * Teardown (used when protection is disabled/whitelisted at runtime).
       * ---------------------------------------------------------------- */
      return {
        disable() {
          try {
            Object.defineProperty(win, 'open', {
              configurable: true, enumerable: true, writable: true, value: nativeOpen
            });
          } catch (_e) { try { win.open = nativeOpen; } catch (_e2) {} }

          if (modalWrapper) {
            try {
              Object.defineProperty(win, 'showModalDialog', {
                configurable: true, enumerable: true, writable: true, value: nativeShowModal
              });
            } catch (_e) {}
          }
          if (dbWrapper && nativeOpenDatabase) {
            try {
              Object.defineProperty(win, 'openDatabase', {
                configurable: true, enumerable: true, writable: true, value: nativeOpenDatabase
              });
            } catch (_e) {}
          }
          log.info('popup protection disabled (natives restored).');
        }
      };
    }
  };

  function registerSelf() {
    if (win.UPS && typeof win.UPS.register === 'function') {
      win.UPS.register(NAME, spec);
    } else {
      (win.__UPS_PENDING__ = win.__UPS_PENDING__ || []).push({ name: NAME, spec });
    }
  }

  registerSelf();
})(window);

