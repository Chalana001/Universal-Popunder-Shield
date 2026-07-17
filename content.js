/*
 * content.js  (isolated world, document_start, all frames)
 * =========================================================================
 * Universal Popunder Shield — bridge between the page's MAIN world and the
 * extension service worker.
 *
 * Why a bridge?
 *   The real protection has to run in the page's MAIN world so it can
 *   override window.open, location, history, etc. But the MAIN world cannot
 *   talk to chrome.runtime. This isolated content script:
 *
 *     1. Injects utils.js + inject.js + all guard modules into the MAIN world
 *        (via <script src=chrome-extension://...>) at document_start.
 *     2. Passes the initial config down through a bootstrap <script> so the
 *        guards can start synchronously BEFORE any page script runs.
 *     3. Relays window.postMessage events from the MAIN world up to the
 *        service worker (block reports), and pushes config updates back down.
 *
 * Everything is best-effort and defensive: a failure here must never break
 * the host page.
 * =========================================================================
 */

(function () {
  'use strict';

  const BRIDGE_ID = 'UPS_BRIDGE';

  // Ordered list of MAIN-world files to inject. utils.js MUST be first so the
  // namespace exists; inject.js MUST be last so it can orchestrate the rest.
  const MODULES = [
    'utils.js',
    'popupBlocker.js',
    'redirectEngine.js',
    'clickProtection.js',
    'mutationGuard.js',
    'navigationGuard.js',
    'networkGuard.js',
    'inject.js'
  ];

  /* --------------------------------------------------------------------
   * 1. Fetch config, then inject MAIN-world scripts synchronously.
   * ------------------------------------------------------------------ */

  let bootstrapped = false;

  function injectAll(config) {
    if (bootstrapped) return;
    bootstrapped = true;

    // (a) Hand the config to the page via an inline bootstrap script. Using a
    // data attribute avoids timing races: it is present before module code
    // reads it.
    try {
      const boot = document.createElement('script');
      boot.textContent =
        'window.__UPS_BOOTSTRAP__ = ' + JSON.stringify({
          config: config,
          bridgeId: BRIDGE_ID
        }) + ';';
      (document.documentElement || document.head || document).appendChild(boot);
      boot.remove();
    } catch (_e) { /* ignore */ }

    // (b) Inject each module file in order. Using src (not inline) keeps them
    // cacheable and CSP-friendly for extension resources.
    for (const file of MODULES) {
      try {
        const s = document.createElement('script');
        s.src = chrome.runtime.getURL(file);
        s.async = false; // preserve execution order
        s.dataset.upsModule = file;
        (document.documentElement || document.head || document).appendChild(s);
        // Remove the tag after load to keep the DOM clean; code already ran.
        s.onload = () => s.remove();
      } catch (_e) { /* ignore individual failures */ }
    }
  }

  function requestConfigAndInject() {
    let responded = false;

    try {
      chrome.runtime.sendMessage({ action: 'ups:getConfig' }, (resp) => {
        // Swallow "receiving end does not exist" during early startup.
        void chrome.runtime.lastError;
        responded = true;
        const config = resp && resp.config ? resp.config : null;
        injectAll(config);
      });
    } catch (_e) {
      // Extension context invalidated — inject with null config (defaults).
      injectAll(null);
      return;
    }

    // Safety net: if the SW is slow/asleep, inject with defaults quickly so
    // protection still starts at document_start.
    setTimeout(() => {
      if (!responded) injectAll(null);
    }, 50);
  }

  /* --------------------------------------------------------------------
   * 2. MAIN world -> service worker relay.
   *    Guards call window.postMessage({source: BRIDGE_ID, ...}).
   * ------------------------------------------------------------------ */

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== BRIDGE_ID || !data.action) return;

    // Forward block reports to the background for counting/badge.
    if (data.action === 'ups:reportBlock') {
      try {
        chrome.runtime.sendMessage(
          { action: 'ups:reportBlock', type: data.type, detail: data.detail },
          () => void chrome.runtime.lastError
        );
      } catch (_e) { /* context gone */ }
    }
  }, false);

  /* --------------------------------------------------------------------
   * 3. Service worker -> MAIN world relay (config updates).
   * ------------------------------------------------------------------ */

  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || msg.action !== 'ups:configUpdated') return;
    try {
      window.postMessage(
        { source: BRIDGE_ID, action: 'ups:configUpdated', config: msg.config },
        '*'
      );
    } catch (_e) { /* ignore */ }
  });

  /* --------------------------------------------------------------------
   * Kick off.
   * ------------------------------------------------------------------ */

  requestConfigAndInject();
})();
