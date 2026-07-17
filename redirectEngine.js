/*
 * redirectEngine.js  (MAIN world guard)  — PHASE 3
 * =========================================================================
 * Universal Popunder Shield — redirect / navigation-abuse protection.
 *
 * Threats handled
 * ---------------
 *   - location.assign / location.replace / location.reload abuse
 *   - direct writes to location.href / window.location = "..."
 *   - history.pushState / replaceState / go / forward / back abuse
 *   - setTimeout / setInterval "delayed redirect" chains
 *   - redirect immediately after a click ("clickunder" style hop) or after
 *     a window.open (popunder staging)
 *
 * Core policy
 * -----------
 * A TOP-FRAME navigation is BLOCKED when it is not attributable to a genuine,
 * recent user gesture AND it is either:
 *      (a) cross-origin, or
 *      (b) to a blacklisted / regex-matched URL, or
 *      (c) fired from inside a timer callback that itself had no gesture.
 *
 * Same-origin navigations WITHOUT a gesture are allowed (SPAs, analytics
 * routers, framework redirects rely on these) unless the target is
 * blacklisted. This keeps sites working while still killing the classic
 * "silently bounce the user to an ad domain" pattern.
 *
 * Sub-frame (iframe) navigations are far less risky for popunders and are not
 * blocked here to avoid breaking embedded widgets; the mutation/network guards
 * handle malicious iframes instead.
 * =========================================================================
 */

(function (win) {
  'use strict';

  const NAME = 'redirectEngine';
  const FEATURE = 'redirect';

  const spec = {
    feature: FEATURE,
    init(ctx) {
      const { log, U, reportBlock, getConfig, hadRecentGesture } = ctx;

      const isTopFrame = (function () {
        try { return win.top === win.self; } catch (_e) { return false; }
      })();

      const BLOCK_TYPES = (U && U.BLOCK_TYPES) || {
        REDIRECT: 'redirect', NAVIGATION: 'navigation'
      };

      // Depth counter: >0 while executing inside a timer callback. Redirects
      // fired during a timer with no fresh gesture are highly suspicious.
      let timerDepth = 0;

      /* ----------------------------------------------------------------
       * Shared decision function for a candidate navigation target.
       * Returns { block, reason } .
       * ---------------------------------------------------------------- */
      function currentOrigin() {
        try { return win.location.origin; } catch (_e) { return ''; }
      }

      function resolveUrl(raw) {
        try { return new URL(String(raw), win.location.href); }
        catch (_e) { return null; }
      }

      function sameOrigin(urlObj) {
        if (!urlObj) return true; // relative / unparseable -> treat as same
        return urlObj.origin === currentOrigin();
      }

      function decideNavigation(raw, kind) {
        const config = getConfig();
        const urlObj = resolveUrl(raw);
        const href = urlObj ? urlObj.href : String(raw || '');

        // 1. Blacklist / regex -> always block, any frame.
        if (href && U) {
          const hit = U.isUrlBlocked(href, config);
          if (hit.blocked) return { block: true, reason: 'blacklist ' + hit.reason, href };
        }

        // Only police the TOP frame beyond blacklist checks.
        if (!isTopFrame) return { block: false, reason: 'subframe', href };

        const gesture = hadRecentGesture();
        const cross = !sameOrigin(urlObj);
        const inTimer = timerDepth > 0;

        // 2. Fresh user gesture => allow (genuine navigation / link).
        if (gesture) return { block: false, reason: 'user-initiated', href };

        // 3. No gesture, fired from a timer callback => delayed redirect.
        if (inTimer && (cross || kind === 'assign' || kind === 'replace' || kind === 'href')) {
          return { block: true, reason: 'timer-redirect', href };
        }

        // 4. No gesture + cross-origin top-frame nav => popunder/clickunder hop.
        if (cross) return { block: true, reason: 'cross-origin-no-gesture', href };

        // 5. Same-origin, no gesture => allow (SPA / framework routing).
        return { block: false, reason: 'same-origin-allowed', href };
      }

      function blockNav(kind, verdict) {
        reportBlock(BLOCK_TYPES.REDIRECT, { kind, url: verdict.href, reason: verdict.reason });
        log.block('redirect', { kind, url: verdict.href, reason: verdict.reason });
      }

      /* ================================================================
       * 1. location method overrides (assign / replace / reload)
       * ================================================================ */

      const loc = win.location;
      const nativeAssign = loc.assign ? loc.assign.bind(loc) : null;
      const nativeReplace = loc.replace ? loc.replace.bind(loc) : null;
      const nativeReload = loc.reload ? loc.reload.bind(loc) : null;

      // location is host-provided; its own properties are usually
      // non-configurable, but assign/replace/reload are writable on the
      // instance in practice. We defensively try defineProperty then fallback.
      function installLocMethod(name, native, kind) {
        if (!native) return null;
        const wrapper = function (url) {
          const verdict = decideNavigation(url, kind);
          if (verdict.block) { blockNav(kind, verdict); return; }
          return native(url);
        };
        spoof(wrapper, name);
        try {
          Object.defineProperty(loc, name, {
            configurable: true, enumerable: false, writable: true, value: wrapper
          });
        } catch (_e) {
          try { loc[name] = wrapper; } catch (_e2) { return null; }
        }
        return wrapper;
      }

      const wrapAssign = installLocMethod('assign', nativeAssign, 'assign');
      const wrapReplace = installLocMethod('replace', nativeReplace, 'replace');

      // reload: only abuse-relevant as part of a flood; block if in a timer
      // without a gesture (reload loops), otherwise allow.
      let wrapReload = null;
      if (nativeReload) {
        wrapReload = function () {
          if (isTopFrame && !hadRecentGesture() && timerDepth > 0) {
            reportBlock(BLOCK_TYPES.REDIRECT, { kind: 'reload', reason: 'timer-reload-loop' });
            log.block('redirect', { kind: 'reload', reason: 'timer-reload-loop' });
            return;
          }
          return nativeReload.apply(loc, arguments);
        };
        spoof(wrapReload, 'reload');
        try {
          Object.defineProperty(loc, 'reload', {
            configurable: true, enumerable: false, writable: true, value: wrapReload
          });
        } catch (_e) { try { loc.reload = wrapReload; } catch (_e2) {} }
      }

      /* ================================================================
       * 2. location.href / window.location = "..." interception
       * ----------------------------------------------------------------
       * We cannot redefine window.location itself reliably, but we CAN
       * intercept `location.href = x` by defining an accessor for `href`
       * on the location object where permitted. Where the browser forbids
       * it (non-configurable), we fall back to leaving href alone (assign/
       * replace + timer/gesture checks still cover the common attacks).
       * ================================================================ */

      let hrefGuarded = false;
      try {
        const hrefDesc = Object.getOwnPropertyDescriptor(loc, 'href') ||
                         Object.getOwnPropertyDescriptor(Object.getPrototypeOf(loc) || {}, 'href');
        if (hrefDesc && hrefDesc.configurable) {
          const nativeHrefSet = hrefDesc.set ? hrefDesc.set.bind(loc) : (v) => { nativeAssign && nativeAssign(v); };
          const nativeHrefGet = hrefDesc.get ? hrefDesc.get.bind(loc) : () => loc.toString();
          Object.defineProperty(loc, 'href', {
            configurable: true,
            enumerable: true,
            get() { return nativeHrefGet(); },
            set(v) {
              const verdict = decideNavigation(v, 'href');
              if (verdict.block) { blockNav('href', verdict); return; }
              nativeHrefSet(v);
            }
          });
          hrefGuarded = true;
        }
      } catch (_e) { hrefGuarded = false; }

      /* ================================================================
       * 3. history overrides
       * ================================================================ */

      const history = win.history;
      const nativePush = history && history.pushState ? history.pushState.bind(history) : null;
      const nativeReplaceState = history && history.replaceState ? history.replaceState.bind(history) : null;
      const nativeGo = history && history.go ? history.go.bind(history) : null;
      const nativeForward = history && history.forward ? history.forward.bind(history) : null;
      const nativeBack = history && history.back ? history.back.bind(history) : null;

      // pushState/replaceState abuse: rapid flooding is used to trap the back
      // button. We throttle obvious floods; blacklisted URLs are blocked.
      let stateTimes = [];
      function stateFlood() {
        const t = Date.now();
        stateTimes = stateTimes.filter((x) => t - x < 1000);
        stateTimes.push(t);
        return stateTimes.length > 20; // >20 state changes/sec = trap
      }

      function wrapState(native, kind) {
        if (!native) return null;
        const w = function (data, title, url) {
          if (url && U) {
            const hit = U.isUrlBlocked(String(url), getConfig());
            if (hit.blocked) {
              reportBlock(BLOCK_TYPES.NAVIGATION, { kind, url: String(url), reason: hit.reason });
              log.block('navigation', { kind, url: String(url), reason: hit.reason });
              return;
            }
          }
          if (isTopFrame && stateFlood() && !hadRecentGesture()) {
            reportBlock(BLOCK_TYPES.NAVIGATION, { kind, reason: 'history-flood' });
            log.block('navigation', { kind, reason: 'history-flood' });
            return;
          }
          return native(data, title, url);
        };
        spoof(w, kind);
        return w;
      }

      const wrapPush = wrapState(nativePush, 'pushState');
      const wrapReplaceState = wrapState(nativeReplaceState, 'replaceState');
      if (wrapPush) safeAssign(history, 'pushState', wrapPush);
      if (wrapReplaceState) safeAssign(history, 'replaceState', wrapReplaceState);

      // go/forward/back: block only automated (no-gesture, in-timer) misuse
      // that is used to bounce navigation; normal button/link use has gesture.
      let wrapGo = null, wrapForward = null, wrapBack = null;
      if (nativeGo) {
        wrapGo = function (delta) {
          if (isTopFrame && timerDepth > 0 && !hadRecentGesture()) {
            reportBlock(BLOCK_TYPES.NAVIGATION, { kind: 'go', reason: 'timer-history-abuse' });
            log.block('navigation', { kind: 'go', reason: 'timer-history-abuse' });
            return;
          }
          return nativeGo(delta);
        };
        spoof(wrapGo, 'go');
        safeAssign(history, 'go', wrapGo);
      }
      if (nativeForward) {
        wrapForward = function () {
          if (isTopFrame && timerDepth > 0 && !hadRecentGesture()) {
            reportBlock(BLOCK_TYPES.NAVIGATION, { kind: 'forward', reason: 'timer-history-abuse' });
            log.block('navigation', { kind: 'forward', reason: 'timer-history-abuse' });
            return;
          }
          return nativeForward();
        };
        spoof(wrapForward, 'forward');
        safeAssign(history, 'forward', wrapForward);
      }
      if (nativeBack) {
        wrapBack = function () {
          if (isTopFrame && timerDepth > 0 && !hadRecentGesture()) {
            reportBlock(BLOCK_TYPES.NAVIGATION, { kind: 'back', reason: 'timer-history-abuse' });
            log.block('navigation', { kind: 'back', reason: 'timer-history-abuse' });
            return;
          }
          return nativeBack();
        };
        spoof(wrapBack, 'back');
        safeAssign(history, 'back', wrapBack);
      }

      /* ================================================================
       * 4. Timer-based redirect detection (setTimeout / setInterval)
       * ----------------------------------------------------------------
       * We wrap the callbacks so that while they run, timerDepth>0. The
       * location/history wrappers above then treat navigations fired inside
       * as "delayed redirects" and apply the stricter gesture policy.
       * ================================================================ */

      const nativeSetTimeout = win.setTimeout;
      const nativeSetInterval = win.setInterval;

      function wrapTimer(nativeTimer, label) {
        if (typeof nativeTimer !== 'function') return null;
        const w = function (handler, timeout) {
          const rest = Array.prototype.slice.call(arguments, 2);
          if (typeof handler !== 'function') {
            // String handlers (eval-style) are a classic injection vector.
            // Neutralize them: they cannot carry a user gesture and are rare
            // in legit code. We run nothing but keep timer semantics.
            if (typeof handler === 'string') {
              log.warn(label + ' string handler suppressed:', String(handler).slice(0, 80));
              return nativeTimer.call(win, function () {}, timeout);
            }
            return nativeTimer.apply(win, arguments);
          }
          const wrapped = function () {
            timerDepth++;
            try { return handler.apply(this, arguments); }
            finally { timerDepth--; }
          };
          return nativeTimer.apply(win, [wrapped, timeout].concat(rest));
        };
        spoof(w, label);
        return w;
      }

      const wrapSetTimeout = wrapTimer(nativeSetTimeout, 'setTimeout');
      const wrapSetInterval = wrapTimer(nativeSetInterval, 'setInterval');
      if (wrapSetTimeout) safeAssign(win, 'setTimeout', wrapSetTimeout);
      if (wrapSetInterval) safeAssign(win, 'setInterval', wrapSetInterval);

      log.info('redirect protection active. topFrame=', isTopFrame, 'hrefGuard=', hrefGuarded);

      /* ----------------------------------------------------------------
       * helpers
       * ---------------------------------------------------------------- */
      function spoof(fn, name) {
        try { Object.defineProperty(fn, 'name', { value: name, configurable: true }); } catch (_e) {}
        try {
          const s = 'function ' + name + '() { [native code] }';
          fn.toString = function () { return s; };
        } catch (_e) {}
      }
      function safeAssign(obj, prop, value) {
        try {
          Object.defineProperty(obj, prop, {
            configurable: true, enumerable: false, writable: true, value
          });
        } catch (_e) {
          try { obj[prop] = value; } catch (_e2) {}
        }
      }

      /* ----------------------------------------------------------------
       * Teardown — restore all natives.
       * ---------------------------------------------------------------- */
      return {
        disable() {
          try { if (nativeAssign) safeAssign(loc, 'assign', nativeAssign); } catch (_e) {}
          try { if (nativeReplace) safeAssign(loc, 'replace', nativeReplace); } catch (_e) {}
          try { if (nativeReload) safeAssign(loc, 'reload', nativeReload); } catch (_e) {}
          try { if (nativePush) safeAssign(history, 'pushState', nativePush); } catch (_e) {}
          try { if (nativeReplaceState) safeAssign(history, 'replaceState', nativeReplaceState); } catch (_e) {}
          try { if (nativeGo) safeAssign(history, 'go', nativeGo); } catch (_e) {}
          try { if (nativeForward) safeAssign(history, 'forward', nativeForward); } catch (_e) {}
          try { if (nativeBack) safeAssign(history, 'back', nativeBack); } catch (_e) {}
          try { if (nativeSetTimeout) safeAssign(win, 'setTimeout', nativeSetTimeout); } catch (_e) {}
          try { if (nativeSetInterval) safeAssign(win, 'setInterval', nativeSetInterval); } catch (_e) {}
          // href accessor cannot be cleanly reverted to the host default; the
          // getter/setter we installed simply delegate to natives, so leaving
          // it in place is harmless when disabled (decisions become allow).
          log.info('redirect protection disabled (natives restored).');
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

