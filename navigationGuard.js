/*
 * navigationGuard.js  (MAIN world guard)
 * =========================================================================
 * Phase 1: registration + scaffold. Full navigation-abuse detection
 * (beforeunload / blur+focus popunder patterns / visibilitychange tricks)
 * is implemented in Phase 3/Phase 4 alongside redirect + click engines.
 * =========================================================================
 */

(function (win) {
  'use strict';

  const NAME = 'navigationGuard';
  const FEATURE = 'navigation';

  const spec = {
    feature: FEATURE,
    init(ctx) {
      const { log } = ctx;
      log.info('initialized (Phase 1 scaffold).');
      // Later phases will monitor blur/focus/visibilitychange sequences and
      // suspicious top-frame navigation here.
      return {
        disable() { log.info('disabled.'); }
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
