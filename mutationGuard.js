/*
 * mutationGuard.js  (MAIN world guard)  — PHASE 5
 * =========================================================================
 * Universal Popunder Shield — DOM injection detection engine.
 *
 * Runs a single MutationObserver on <html> (documentElement) from
 * document_start and inspects every added node. It targets the elements ad /
 * popunder networks inject at runtime:
 *
 *   - <script>  : blacklisted src OR popunder-signature inline code
 *   - <iframe>  : blacklisted src OR hidden/1x1/offscreen ad frames
 *   - <embed> / <object> : blacklisted data/src (flash-era ad vectors)
 *   - <link>    : prefetch/preload/prerender pointing at blacklisted URLs
 *   - <a target="_blank"> with blacklisted href (auto-click bait)
 *
 * Policy
 * ------
 * We only REMOVE nodes that are clearly malicious (blacklist/regex hit) or
 * that are hidden ad frames. Visible, non-blacklisted content is left alone
 * so the site keeps working. Everything is event-driven — NO polling.
 *
 * Because we run in the MAIN world at document_start, we can catch and remove
 * a <script> node the instant it is appended, before the browser fetches or
 * executes it in the common case. As a defense-in-depth measure we also
 * blank its src and set the "type" to a non-executable value.
 * =========================================================================
 */

(function (win) {
  'use strict';

  const NAME = 'mutationGuard';
  const FEATURE = 'mutation';

  const spec = {
    feature: FEATURE,
    init(ctx) {
      const { log, U, reportBlock, getConfig } = ctx;

      const doc = win.document;
      const BT = (U && U.BLOCK_TYPES) || {
        SCRIPT: 'script', IFRAME: 'iframe', NETWORK: 'network'
      };

      const MO = win.MutationObserver || win.WebKitMutationObserver;
      if (!MO) {
        log.warn('MutationObserver unavailable; mutation guard inactive.');
        return { disable() {} };
      }

      // Inline-script popunder signatures. Deliberately conservative to avoid
      // false positives on normal site code.
      const INLINE_SIGNATURE = /(window\.open\s*\([^)]*\)[\s\S]{0,120}(blur|focus)\s*\(|popunder|popMagic|_pop\b|clickunder|adcash|propellerads|onclick\s*=\s*["'][^"']*window\.open)/i;

      let pageLoaded = doc.readyState === 'complete';
      win.addEventListener('load', () => { pageLoaded = true; }, { once: true, capture: true });

      // PHASE 9: track elements we've already inspected-and-cleared so that
      // overlapping mutation records (e.g. a childList add followed by an
      // attribute change on the same node in the same batch) don't re-run the
      // full check. A WeakSet lets the GC reclaim entries automatically, so
      // this never leaks memory even on long-lived pages. Nodes whose src/data
      // later changes are re-checked via the attribute path (which deletes
      // them from the set first), so correctness is preserved.
      const cleared = new WeakSet();

      /* ----------------------------------------------------------------
       * Element inspectors
       * ---------------------------------------------------------------- */

      function urlBlocked(url) {
        if (!url || !U) return false;
        try {
          const abs = new URL(String(url), win.location.href).href;
          return U.isUrlBlocked(abs, getConfig()).blocked ? abs : false;
        } catch (_e) {
          return U.isUrlBlocked(String(url), getConfig()).blocked ? String(url) : false;
        }
      }

      function removeNode(node, type, detail) {
        try {
          // Neutralize before removal in case the browser races us.
          if (node.tagName === 'SCRIPT') {
            try { node.type = 'javascript/blocked'; } catch (_e) {}
            try { node.src = ''; } catch (_e) {}
            try { node.textContent = ''; } catch (_e) {}
          } else {
            try { node.src = 'about:blank'; } catch (_e) {}
          }
          if (node.parentNode) node.parentNode.removeChild(node);
        } catch (_e) { /* ignore */ }
        reportBlock(type, detail);
        log.block(type, detail);
      }

      function isHiddenAdFrame(el) {
        try {
          // Attribute-level tiny frames (checked even before layout).
          const wAttr = parseInt(el.getAttribute('width') || '', 10);
          const hAttr = parseInt(el.getAttribute('height') || '', 10);
          if (!isNaN(wAttr) && !isNaN(hAttr) && wAttr <= 2 && hAttr <= 2) return true;

          const style = el.getAttribute('style') || '';
          if (/display\s*:\s*none/i.test(style)) return true;
          if (/opacity\s*:\s*0(\.0*)?\b/i.test(style)) return true;
          if (/visibility\s*:\s*hidden/i.test(style)) return true;

          // Computed style / geometry when available.
          if (win.getComputedStyle && el.isConnected) {
            const cs = win.getComputedStyle(el);
            if (cs) {
              if (cs.display === 'none' || cs.visibility === 'hidden') return true;
              if (parseFloat(cs.opacity) === 0) return true;
            }
            const r = el.getBoundingClientRect();
            if ((r.width <= 2 && r.height <= 2)) return true;
            // Far offscreen.
            const vw = win.innerWidth || 0, vh = win.innerHeight || 0;
            if (r.right < -1000 || r.bottom < -1000 ||
                (vw && r.left > vw + 2000) || (vh && r.top > vh + 2000)) return true;
          }
        } catch (_e) {}
        return false;
      }

      function inspect(node) {
        if (!node || node.nodeType !== 1) return;
        const tag = node.tagName;
        if (!tag) return;

        switch (tag) {
          case 'SCRIPT': {
            const src = node.getAttribute && node.getAttribute('src');
            const hit = src ? urlBlocked(src) : false;
            if (hit) {
              removeNode(node, BT.SCRIPT, { reason: 'blacklist', url: hit, late: pageLoaded });
              return;
            }
            // Inline script signature check (only when no src).
            if (!src) {
              const code = node.textContent || '';
              if (code && INLINE_SIGNATURE.test(code)) {
                removeNode(node, BT.SCRIPT, { reason: 'inline-signature', late: pageLoaded });
                return;
              }
            }
            // Late-loaded external script from a fresh third-party origin is a
            // soft signal; we only log it (do not remove) to avoid breakage.
            if (src && pageLoaded) {
              log.info('late external script observed:', src);
            }
            break;
          }

          case 'IFRAME': {
            const src = node.getAttribute && node.getAttribute('src');
            const hit = src ? urlBlocked(src) : false;
            if (hit) {
              removeNode(node, BT.IFRAME, { reason: 'blacklist', url: hit });
              return;
            }
            if (isHiddenAdFrame(node)) {
              // Only remove hidden frames that look like ad frames: either a
              // cross-origin src or no src (staging) is required, to avoid
              // nuking legitimate hidden utility iframes used by widgets.
              const cross = src ? isCrossOrigin(src) : false;
              if (cross || !src) {
                removeNode(node, BT.IFRAME, { reason: 'hidden-adframe', url: src || '(none)' });
                return;
              }
            }
            break;
          }

          case 'EMBED':
          case 'OBJECT': {
            const src = (node.getAttribute && (node.getAttribute('src') || node.getAttribute('data'))) || '';
            const hit = src ? urlBlocked(src) : false;
            if (hit) {
              removeNode(node, BT.IFRAME, { reason: 'blacklist-' + tag.toLowerCase(), url: hit });
              return;
            }
            break;
          }

          case 'LINK': {
            const rel = (node.getAttribute && (node.getAttribute('rel') || '')).toLowerCase();
            if (/prefetch|preload|prerender|dns-prefetch|preconnect/.test(rel)) {
              const href = node.getAttribute('href');
              const hit = href ? urlBlocked(href) : false;
              if (hit) {
                removeNode(node, BT.NETWORK, { reason: 'blacklist-link', rel, url: hit });
                return;
              }
            }
            break;
          }

          case 'A': {
            const target = (node.getAttribute && node.getAttribute('target')) || '';
            if (target === '_blank') {
              const href = node.getAttribute('href');
              const hit = href ? urlBlocked(href) : false;
              if (hit) {
                // Don't remove the anchor (may be visible UI); just defuse it.
                try {
                  node.removeAttribute('href');
                  node.setAttribute('data-ups-blocked', '1');
                } catch (_e) {}
                reportBlock(BT.NETWORK, { reason: 'blacklist-anchor', url: hit });
                log.block('navigation', { reason: 'blacklist-anchor', url: hit });
              }
            }
            break;
          }
        }

        // Recurse into element subtrees added as a chunk (e.g. innerHTML).
        if (node.children && node.children.length) {
          // Only look for the tags we care about to keep this cheap. The
          // matches are already flattened, so we inspect each WITHOUT
          // recursing again (inspectNoRecurse), preventing any loop.
          const selectors = 'script,iframe,embed,object,link,a[target="_blank"]';
          let matches = null;
          try { matches = node.querySelectorAll(selectors); } catch (_e) { matches = null; }
          if (matches) {
            for (let i = 0; i < matches.length; i++) inspectNoRecurse(matches[i]);
          }
        }
      }

      // Single-node inspection with NO subtree recursion. Used for
      // querySelectorAll results (already flattened) and attribute changes.
      function inspectNoRecurse(node) {
        if (!node || node.nodeType !== 1) return;
        const tag = node.tagName;
        if (!tag) return;
        // Skip nodes already inspected-and-cleared this session (see WeakSet
        // note above). SCRIPT/IFRAME/EMBED/OBJECT can change src later; the
        // attribute-mutation path removes them from `cleared` before calling
        // us, so a genuine src change is always re-evaluated.
        if (cleared.has(node)) return;
        if (tag === 'SCRIPT') {
          const src = node.getAttribute && node.getAttribute('src');
          const hit = src ? urlBlocked(src) : false;
          if (hit) { removeNode(node, BT.SCRIPT, { reason: 'blacklist', url: hit, late: pageLoaded }); return; }
          if (!src) {
            const code = node.textContent || '';
            if (code && INLINE_SIGNATURE.test(code)) removeNode(node, BT.SCRIPT, { reason: 'inline-signature', late: pageLoaded });
          }
        } else if (tag === 'IFRAME') {
          const src = node.getAttribute && node.getAttribute('src');
          const hit = src ? urlBlocked(src) : false;
          if (hit) { removeNode(node, BT.IFRAME, { reason: 'blacklist', url: hit }); return; }
          if (isHiddenAdFrame(node)) {
            const cross = src ? isCrossOrigin(src) : false;
            if (cross || !src) removeNode(node, BT.IFRAME, { reason: 'hidden-adframe', url: src || '(none)' });
          }
        } else if (tag === 'EMBED' || tag === 'OBJECT') {
          const src = (node.getAttribute && (node.getAttribute('src') || node.getAttribute('data'))) || '';
          const hit = src ? urlBlocked(src) : false;
          if (hit) removeNode(node, BT.IFRAME, { reason: 'blacklist-' + tag.toLowerCase(), url: hit });
        } else if (tag === 'LINK') {
          const rel = (node.getAttribute && (node.getAttribute('rel') || '')).toLowerCase();
          if (/prefetch|preload|prerender|dns-prefetch|preconnect/.test(rel)) {
            const href = node.getAttribute('href');
            const hit = href ? urlBlocked(href) : false;
            if (hit) removeNode(node, BT.NETWORK, { reason: 'blacklist-link', rel, url: hit });
          }
        } else if (tag === 'A') {
          const target = (node.getAttribute && node.getAttribute('target')) || '';
          if (target === '_blank') {
            const href = node.getAttribute('href');
            const hit = href ? urlBlocked(href) : false;
            if (hit) {
              try { node.removeAttribute('href'); node.setAttribute('data-ups-blocked', '1'); } catch (_e) {}
              reportBlock(BT.NETWORK, { reason: 'blacklist-anchor', url: hit });
              log.block('navigation', { reason: 'blacklist-anchor', url: hit });
            }
          }
        }
        // Survived every check for its current attributes: remember it so
        // duplicate mutation records in the same batch skip re-inspection.
        try { cleared.add(node); } catch (_e) {}
      }

      function isCrossOrigin(url) {
        try {
          const u = new URL(String(url), win.location.href);
          return u.origin !== win.location.origin;
        } catch (_e) { return false; }
      }

      /* ----------------------------------------------------------------
       * Observer
       * ---------------------------------------------------------------- */

      const observer = new MO((mutations) => {
        for (const m of mutations) {
          if (m.addedNodes && m.addedNodes.length) {
            for (let i = 0; i < m.addedNodes.length; i++) {
              inspect(m.addedNodes[i]);
            }
          }
          // Attribute changes that set a blacklisted src on an existing frame
          // /script (e.g. deferred assignment).
          if (m.type === 'attributes' && m.target && m.target.nodeType === 1) {
            const t = m.target;
            if ((t.tagName === 'IFRAME' || t.tagName === 'SCRIPT' ||
                 t.tagName === 'EMBED' || t.tagName === 'OBJECT') &&
                (m.attributeName === 'src' || m.attributeName === 'data')) {
              // The src/data changed, so any prior "cleared" verdict is stale:
              // force a fresh inspection of the new target.
              try { cleared.delete(t); } catch (_e) {}
              inspectNoRecurse(t);
            }
          }
        }
      });

      function startObserving() {
        const root = doc.documentElement || doc;
        try {
          observer.observe(root, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['src', 'data']
          });
        } catch (e) {
          log.warn('failed to start observer:', e);
        }
      }

      // documentElement exists at document_start for HTML docs; if not, wait.
      if (doc.documentElement) {
        startObserving();
      } else {
        const readyCheck = win.setTimeout(function poll() {
          if (doc.documentElement) startObserving();
          else win.setTimeout(poll, 0);
        }, 0);
        void readyCheck;
      }

      // Sweep anything already present at init (scripts placed before us).
      try {
        const existing = doc.querySelectorAll('script[src],iframe[src],embed,object,link[rel]');
        for (let i = 0; i < existing.length; i++) inspectNoRecurse(existing[i]);
      } catch (_e) {}

      log.info('mutation guard active.');

      /* ----------------------------------------------------------------
       * Teardown
       * ---------------------------------------------------------------- */
      return {
        disable() {
          try { observer.disconnect(); } catch (_e) {}
          log.info('mutation guard disabled.');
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

