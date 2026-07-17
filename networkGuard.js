/*
 * networkGuard.js  (MAIN world guard)  — PHASE 6
 * =========================================================================
 * Universal Popunder Shield — network request protection.
 *
 * Popunder / ad networks don't only open windows; they also phone home and
 * pull their payloads over the page's own network APIs:
 *
 *   - fetch()                         (config + ad delivery)
 *   - XMLHttpRequest                  (legacy delivery / beacons)
 *   - navigator.sendBeacon()          (fire-and-forget tracking)
 *   - WebSocket / EventSource         (persistent ad channels)
 *
 * This guard intercepts each of those and consults the shared blacklist /
 * regex list (utils.isUrlBlocked). Only requests to KNOWN-BAD hosts/URLs are
 * blocked; everything else passes through untouched, so the site keeps
 * working and no legitimate request is disturbed.
 *
 * Blocking is done WITHOUT throwing into page code: a blocked fetch resolves
 * to a benign empty 204 Response, a blocked XHR quietly completes with an
 * error event, sendBeacon returns true, and WebSocket/EventSource return an
 * inert stub. This mirrors how a network-level blocker would behave and
 * avoids unhandled-rejection noise or script crashes.
 *
 * All native references are captured up-front and the wrappers spoof
 * toString() so anti-adblock sniffers see "native code".
 * =========================================================================
 */

(function (win) {
  'use strict';

  const NAME = 'networkGuard';
  const FEATURE = 'network';

  const spec = {
    feature: FEATURE,
    init(ctx) {
      const { log, U, reportBlock, getConfig } = ctx;

      const BT = (U && U.BLOCK_TYPES) || { NETWORK: 'network' };
      const NETWORK = BT.NETWORK || 'network';

      /* ----------------------------------------------------------------
       * Shared decision helper
       * ---------------------------------------------------------------- */

      function resolve(url) {
        try { return new URL(String(url), win.location.href).href; }
        catch (_e) { return String(url == null ? '' : url); }
      }

      // Returns the resolved URL string if blocked, else false.
      function blockedUrl(url) {
        if (!url || !U) return false;
        const abs = resolve(url);
        try {
          return U.isUrlBlocked(abs, getConfig()).blocked ? abs : false;
        } catch (_e) { return false; }
      }

      function note(api, url, extra) {
        const detail = Object.assign({ api, url }, extra || {});
        reportBlock(NETWORK, detail);
        log.block('network', detail);
      }

      /* ================================================================
       * 1. fetch()
       * ================================================================ */

      const nativeFetch = win.fetch;
      let fetchWrapped = false;
      if (typeof nativeFetch === 'function') {
        const fetchWrapper = function (input, init) {
          let url = '';
          try {
            url = typeof input === 'string'
              ? input
              : (input && input.url) ? input.url : String(input || '');
          } catch (_e) { url = ''; }

          const hit = blockedUrl(url);
          if (hit) {
            note('fetch', hit);
            // Resolve to a benign empty response so callers' .then chains
            // don't reject (which would surface as page errors).
            try {
              return Promise.resolve(new Response('', {
                status: 204, statusText: 'No Content'
              }));
            } catch (_e) {
              return Promise.resolve({
                ok: false, status: 204, statusText: 'No Content',
                url: hit, headers: { get() { return null; } },
                text: () => Promise.resolve(''),
                json: () => Promise.resolve({}),
                blob: () => Promise.resolve(null),
                arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
                clone() { return this; }
              });
            }
          }
          return nativeFetch.apply(win, arguments);
        };
        spoof(fetchWrapper, 'fetch');
        safeAssign(win, 'fetch', fetchWrapper);
        fetchWrapped = true;
      }

      /* ================================================================
       * 2. XMLHttpRequest
       * ----------------------------------------------------------------
       * We wrap open() to remember the target URL on the instance, and
       * send() to enforce the blacklist. Blocked requests do not hit the
       * network; instead we asynchronously emit error + loadend so callers
       * that listen still complete their flow.
       * ================================================================ */

      const XHR = win.XMLHttpRequest;
      let xhrWrapped = false;
      let nativeXhrOpen = null;
      let nativeXhrSend = null;
      if (XHR && XHR.prototype) {
        nativeXhrOpen = XHR.prototype.open;
        nativeXhrSend = XHR.prototype.send;

        if (typeof nativeXhrOpen === 'function' && typeof nativeXhrSend === 'function') {
          const openWrapper = function (method, url) {
            try {
              Object.defineProperty(this, '__upsUrl', {
                value: url, configurable: true, enumerable: false, writable: true
              });
            } catch (_e) { try { this.__upsUrl = url; } catch (_e2) {} }
            return nativeXhrOpen.apply(this, arguments);
          };
          spoof(openWrapper, 'open');

          const sendWrapper = function () {
            const url = this.__upsUrl;
            const hit = blockedUrl(url);
            if (hit) {
              note('xhr', hit);
              const self = this;
              // Emit a failure asynchronously to mimic a blocked request.
              const fail = function () {
                try {
                  self.dispatchEvent(new Event('error'));
                } catch (_e) {}
                try {
                  self.dispatchEvent(new Event('loadend'));
                } catch (_e) {}
              };
              try {
                (win.queueMicrotask ? win.queueMicrotask : function (f) { win.setTimeout(f, 0); })(fail);
              } catch (_e) { win.setTimeout(fail, 0); }
              return; // never touch the network
            }
            return nativeXhrSend.apply(this, arguments);
          };
          spoof(sendWrapper, 'send');

          safeAssign(XHR.prototype, 'open', openWrapper);
          safeAssign(XHR.prototype, 'send', sendWrapper);
          xhrWrapped = true;
        }
      }

      /* ================================================================
       * 3. navigator.sendBeacon()
       * ================================================================ */

      const nav = win.navigator;
      let beaconWrapped = false;
      let nativeSendBeacon = null;
      if (nav && typeof nav.sendBeacon === 'function') {
        nativeSendBeacon = nav.sendBeacon;
        const beaconWrapper = function (url, data) {
          const hit = blockedUrl(url);
          if (hit) {
            note('sendBeacon', hit);
            return true; // pretend it queued; callers rarely branch on false
          }
          try { return nativeSendBeacon.apply(nav, arguments); }
          catch (_e) { return false; }
        };
        spoof(beaconWrapper, 'sendBeacon');
        safeAssign(nav, 'sendBeacon', beaconWrapper);
        beaconWrapped = true;
      }

      /* ================================================================
       * 4. WebSocket  &  EventSource — inert stub for blocked URLs
       * ================================================================ */

      function makeInertSocket() {
        // Minimal EventTarget-like stub that never connects.
        const listeners = {};
        return {
          url: '', readyState: 3 /* CLOSED */, CONNECTING: 0, OPEN: 1,
          CLOSING: 2, CLOSED: 3, bufferedAmount: 0, extensions: '',
          protocol: '', binaryType: 'blob', withCredentials: false,
          onopen: null, onmessage: null, onerror: null, onclose: null,
          send() {}, close() {},
          addEventListener(t, fn) { (listeners[t] = listeners[t] || []).push(fn); },
          removeEventListener(t, fn) {
            if (!listeners[t]) return;
            listeners[t] = listeners[t].filter((f) => f !== fn);
          },
          dispatchEvent() { return false; }
        };
      }

      const nativeWebSocket = win.WebSocket;
      let wsWrapped = false;
      if (typeof nativeWebSocket === 'function') {
        const WSWrapper = function (url, protocols) {
          const hit = blockedUrl(url);
          if (hit) {
            note('websocket', hit);
            return makeInertSocket();
          }
          // Preserve constructor semantics (new WebSocket(...)).
          return protocols !== undefined
            ? new nativeWebSocket(url, protocols)
            : new nativeWebSocket(url);
        };
        // Keep static constants and prototype intact for feature checks.
        try {
          WSWrapper.prototype = nativeWebSocket.prototype;
          WSWrapper.CONNECTING = nativeWebSocket.CONNECTING;
          WSWrapper.OPEN = nativeWebSocket.OPEN;
          WSWrapper.CLOSING = nativeWebSocket.CLOSING;
          WSWrapper.CLOSED = nativeWebSocket.CLOSED;
        } catch (_e) {}
        spoof(WSWrapper, 'WebSocket');
        safeAssign(win, 'WebSocket', WSWrapper);
        wsWrapped = true;
      }

      const nativeEventSource = win.EventSource;
      let esWrapped = false;
      if (typeof nativeEventSource === 'function') {
        const ESWrapper = function (url, config) {
          const hit = blockedUrl(url);
          if (hit) {
            note('eventsource', hit);
            return makeInertSocket();
          }
          return config !== undefined
            ? new nativeEventSource(url, config)
            : new nativeEventSource(url);
        };
        try {
          ESWrapper.prototype = nativeEventSource.prototype;
          ESWrapper.CONNECTING = nativeEventSource.CONNECTING;
          ESWrapper.OPEN = nativeEventSource.OPEN;
          ESWrapper.CLOSED = nativeEventSource.CLOSED;
        } catch (_e) {}
        spoof(ESWrapper, 'EventSource');
        safeAssign(win, 'EventSource', ESWrapper);
        esWrapped = true;
      }

      log.info('network protection active.',
        'fetch=', fetchWrapped, 'xhr=', xhrWrapped, 'beacon=', beaconWrapped,
        'ws=', wsWrapped, 'es=', esWrapped);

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
       * Teardown — restore natives.
       * ---------------------------------------------------------------- */
      return {
        disable() {
          try { if (fetchWrapped && nativeFetch) safeAssign(win, 'fetch', nativeFetch); } catch (_e) {}
          try {
            if (xhrWrapped && XHR && XHR.prototype) {
              if (nativeXhrOpen) safeAssign(XHR.prototype, 'open', nativeXhrOpen);
              if (nativeXhrSend) safeAssign(XHR.prototype, 'send', nativeXhrSend);
            }
          } catch (_e) {}
          try { if (beaconWrapped && nav && nativeSendBeacon) safeAssign(nav, 'sendBeacon', nativeSendBeacon); } catch (_e) {}
          try { if (wsWrapped && nativeWebSocket) safeAssign(win, 'WebSocket', nativeWebSocket); } catch (_e) {}
          try { if (esWrapped && nativeEventSource) safeAssign(win, 'EventSource', nativeEventSource); } catch (_e) {}
          log.info('network protection disabled (natives restored).');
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
