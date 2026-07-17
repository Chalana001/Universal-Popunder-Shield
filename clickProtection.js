/*
 * clickProtection.js  (MAIN world guard)  — PHASE 4
 * =========================================================================
 * Universal Popunder Shield — clickunder / click-hijack protection.
 *
 * Threats handled
 * ---------------
 *   - Clickunder: a single genuine click is hijacked to (a) open an ad
 *     window/tab and (b) send the current window to the background via
 *     blur()/focus() juggling.
 *   - Invisible full-page overlays (transparent anchors / divs with huge
 *     z-index) that swallow the first click and navigate to an ad domain.
 *   - Ad code attaching document/body/window-level 'click' listeners that
 *     call window.open or force navigation.
 *   - window.focus()/window.blur() abuse used to reorder tabs/windows.
 *
 * Design
 * ------
 * This module intentionally does NOT block normal clicks. It:
 *   1. Records genuine user gestures at the earliest capture phase (feeding
 *      the shared gesture tracker used by popup/redirect engines).
 *   2. On each trusted click, inspects the event target for overlay-hijack
 *      characteristics and, if malicious, prevents its navigation.
 *   3. Neutralizes window.focus/blur juggling during the brief post-click
 *      window (the popunder "send-to-back" trick).
 *   4. Wraps addEventListener so suspicious click handlers registered on
 *      window/document/body are sandboxed (their attempts to open popups are
 *      already caught by the popup engine; here we also strip the ones that
 *      are clearly ad-injected and call navigation directly).
 *
 * The popup engine (Phase 2) and redirect engine (Phase 3) do the heavy
 * lifting of actually blocking window.open / navigation. This module closes
 * the click-specific gaps and improves attribution/gesture accuracy.
 * =========================================================================
 */

(function (win) {
  'use strict';

  const NAME = 'clickProtection';
  const FEATURE = 'click';

  const spec = {
    feature: FEATURE,
    init(ctx) {
      const { log, U, reportBlock, getConfig, noteGesture, hadRecentGesture } = ctx;

      const doc = win.document;
      const BLOCK_TYPES = (U && U.BLOCK_TYPES) || { CLICKUNDER: 'clickunder' };
      const CLICKUNDER = BLOCK_TYPES.CLICKUNDER || 'clickunder';

      // Track the moment of the last trusted click to gate focus/blur abuse.
      let lastTrustedClickAt = 0;
      const FOCUS_BLUR_GUARD_MS = 700; // suppress juggling this long after click

      function now() {
        try { return win.performance && win.performance.now ? win.performance.now() : Date.now(); }
        catch (_e) { return Date.now(); }
      }

      /* ================================================================
       * 1. Earliest capture-phase gesture + overlay-hijack detection
       * ================================================================ */

      function isOverlayHijack(el) {
        // Walk up a few ancestors; overlays are often a wrapper around a link.
        let node = el;
        let depth = 0;
        while (node && node.nodeType === 1 && depth < 4) {
          try {
            const cs = win.getComputedStyle(node);
            if (!cs) { node = node.parentNode; depth++; continue; }

            const pos = cs.position;
            const positioned = pos === 'fixed' || pos === 'absolute';
            const z = parseInt(cs.zIndex, 10);
            const highZ = !isNaN(z) && z >= 1000;

            const rect = node.getBoundingClientRect();
            const vw = win.innerWidth || doc.documentElement.clientWidth || 0;
            const vh = win.innerHeight || doc.documentElement.clientHeight || 0;
            const coversMost = vw > 0 && vh > 0 &&
              rect.width >= vw * 0.85 && rect.height >= vh * 0.85;

            const opacity = parseFloat(cs.opacity);
            const invisible = opacity === 0 ||
              cs.backgroundColor === 'transparent' ||
              cs.backgroundColor === 'rgba(0, 0, 0, 0)';

            // A big, high-z, positioned, (near) invisible layer is a classic
            // click-catcher overlay.
            if (positioned && highZ && coversMost && invisible) {
              return node;
            }
          } catch (_e) { /* ignore this node */ }
          node = node.parentNode;
          depth++;
        }
        return null;
      }

      // Extract a would-be navigation target from a clicked element (anchor
      // href, or data-* used by overlay scripts).
      function targetUrlOf(el) {
        let node = el, depth = 0;
        while (node && node.nodeType === 1 && depth < 4) {
          try {
            if (node.tagName === 'A' && node.href) return node.href;
            const d = node.getAttribute && (node.getAttribute('data-href') ||
              node.getAttribute('data-url') || node.getAttribute('data-link'));
            if (d) return d;
          } catch (_e) {}
          node = node.parentNode; depth++;
        }
        return '';
      }

      const captureClick = function (e) {
        try {
          if (!e || !e.isTrusted) return; // only genuine input counts
          noteGesture(true);
          lastTrustedClickAt = now();

          const overlay = isOverlayHijack(e.target);
          if (overlay) {
            const url = targetUrlOf(e.target);
            const config = getConfig();
            const blacklisted = url && U ? U.isUrlBlocked(url, config).blocked : false;

            // Block the overlay's own navigation on this click. We stop the
            // event from reaching the overlay's handlers/anchor. The user's
            // real intended target underneath is not what they see anyway;
            // suppressing the invisible catcher is the correct behavior.
            if (blacklisted || overlay.tagName === 'A' || url) {
              e.preventDefault();
              e.stopImmediatePropagation();
              reportBlock(CLICKUNDER, { kind: 'overlay-hijack', url, blacklisted });
              log.block('clickunder', { kind: 'overlay-hijack', url: url || '(none)' });
            } else {
              // Invisible catcher with no obvious URL: still neutralize the
              // first navigation attempt it may perform.
              e.stopImmediatePropagation();
              reportBlock(CLICKUNDER, { kind: 'overlay-catcher' });
              log.block('clickunder', { kind: 'overlay-catcher' });
            }
          }
        } catch (_e) { /* never break the page */ }
      };

      // Register at capture phase, highest priority (window first).
      win.addEventListener('pointerdown', captureClick, true);
      win.addEventListener('mousedown', captureClick, true);
      win.addEventListener('click', captureClick, true);

      /* ================================================================
       * 2. Neutralize focus/blur juggling right after a click
       * ================================================================ */

      const nativeWinFocus = win.focus;
      const nativeWinBlur = win.blur;

      function withinClickGuard() {
        return (now() - lastTrustedClickAt) <= FOCUS_BLUR_GUARD_MS;
      }

      const focusWrapper = function () {
        // window.focus() during the guard window is the popunder "bring the
        // ad forward / send this back" trick. Suppress it. Outside the guard
        // window we allow it (legit focus management).
        if (withinClickGuard()) {
          reportBlock(CLICKUNDER, { kind: 'focus-juggle' });
          log.block('clickunder', { kind: 'window.focus suppressed' });
          return;
        }
        try { return nativeWinFocus.apply(win, arguments); } catch (_e) {}
      };
      const blurWrapper = function () {
        if (withinClickGuard()) {
          reportBlock(CLICKUNDER, { kind: 'blur-juggle' });
          log.block('clickunder', { kind: 'window.blur suppressed' });
          return;
        }
        try { return nativeWinBlur.apply(win, arguments); } catch (_e) {}
      };

      spoof(focusWrapper, 'focus');
      spoof(blurWrapper, 'blur');
      safeAssign(win, 'focus', focusWrapper);
      safeAssign(win, 'blur', blurWrapper);

      /* ================================================================
       * 3. Sandbox suspicious click handlers added to window/doc/body
       * ----------------------------------------------------------------
       * We wrap addEventListener on the window, document and (once ready)
       * body so that 'click'/'mousedown' handlers whose source clearly opens
       * popups or navigates are wrapped. Wrapped handlers still run, but any
       * window.open / navigation they trigger is already policed by the popup
       * & redirect engines; additionally we flag when such a handler fires
       * without a trusted event.
       * ================================================================ */

      const AD_HANDLER_HINT = /(window\.open|location\s*=|location\.(href|assign|replace)|popunder|clickunder|_top|target\s*=\s*['"]_blank)/i;

      function wrapAddEventListener(proto) {
        if (!proto || proto.__upsClickWrapped) return null;
        const nativeAdd = proto.addEventListener;
        if (typeof nativeAdd !== 'function') return null;

        const wrapped = function (type, listener, options) {
          if ((type === 'click' || type === 'mousedown' || type === 'auxclick') &&
              typeof listener === 'function') {
            let hint = false;
            try { hint = AD_HANDLER_HINT.test(Function.prototype.toString.call(listener)); }
            catch (_e) { hint = false; }

            if (hint) {
              const guarded = function (ev) {
                // If the event is untrusted (synthetic), block the handler:
                // synthetic clicks are how some frameworks auto-fire popunders.
                if (ev && ev.isTrusted === false) {
                  reportBlock(CLICKUNDER, { kind: 'synthetic-click-handler' });
                  log.block('clickunder', { kind: 'synthetic-click-handler' });
                  return;
                }
                try { return listener.apply(this, arguments); }
                catch (e) { log.warn('sandboxed click handler threw:', e); }
              };
              // Preserve identity mapping so removeEventListener still works.
              try { listener.__upsGuarded = guarded; } catch (_e) {}
              return nativeAdd.call(this, type, guarded, options);
            }
          }
          return nativeAdd.call(this, type, listener, options);
        };
        spoof(wrapped, 'addEventListener');

        const nativeRemove = proto.removeEventListener;
        const wrappedRemove = function (type, listener, options) {
          if (listener && listener.__upsGuarded) {
            nativeRemove.call(this, type, listener.__upsGuarded, options);
          }
          return nativeRemove.call(this, type, listener, options);
        };
        spoof(wrappedRemove, 'removeEventListener');

        safeAssign(proto, 'addEventListener', wrapped);
        safeAssign(proto, 'removeEventListener', wrappedRemove);
        try { Object.defineProperty(proto, '__upsClickWrapped', { value: true, configurable: true }); } catch (_e) {}
        return { nativeAdd, nativeRemove };
      }

      // Wrap on EventTarget.prototype covers window, document, and all
      // elements in one place (most robust). Fall back to individual objects.
      let evtWrap = null;
      try {
        evtWrap = wrapAddEventListener(win.EventTarget && win.EventTarget.prototype);
      } catch (_e) { evtWrap = null; }
      if (!evtWrap) {
        wrapAddEventListener(win);
        wrapAddEventListener(doc);
      }

      log.info('click protection active.');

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
       * Teardown
       * ---------------------------------------------------------------- */
      return {
        disable() {
          try { win.removeEventListener('pointerdown', captureClick, true); } catch (_e) {}
          try { win.removeEventListener('mousedown', captureClick, true); } catch (_e) {}
          try { win.removeEventListener('click', captureClick, true); } catch (_e) {}
          try { if (nativeWinFocus) safeAssign(win, 'focus', nativeWinFocus); } catch (_e) {}
          try { if (nativeWinBlur) safeAssign(win, 'blur', nativeWinBlur); } catch (_e) {}
          try {
            if (evtWrap && win.EventTarget && win.EventTarget.prototype) {
              safeAssign(win.EventTarget.prototype, 'addEventListener', evtWrap.nativeAdd);
              safeAssign(win.EventTarget.prototype, 'removeEventListener', evtWrap.nativeRemove);
            }
          } catch (_e) {}
          log.info('click protection disabled.');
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

