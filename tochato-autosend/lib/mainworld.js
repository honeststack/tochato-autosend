/**
 * mainworld.js — the escape hatch from review item 7.
 *
 * If isolated-world insertion is rejected by the page's framework, the
 * background re-runs selectors.js + inserter.js + this file in the page's own
 * JavaScript world via chrome.scripting.executeScript({ world: 'MAIN' }).
 *
 * The isolated-world content script marks its target with a real attribute
 * (`data-tas-target`), which — unlike an expando property — is shared DOM state
 * and therefore visible from both worlds. Communication is a pair of
 * CustomEvents; no extension API is ever exposed to the page.
 */
(function () {
  const REQ = '__tas_mw_req';
  const RES = '__tas_mw_res';
  const TARGET_ATTR = 'data-tas-target';

  if (window.__tasMainWorldReady) return;
  window.__tasMainWorldReady = true;

  document.addEventListener(REQ, function (event) {
    const detail = (event && event.detail) || {};
    const reply = (payload) => {
      document.dispatchEvent(
        new CustomEvent(RES, { detail: Object.assign({ id: detail.id }, payload) })
      );
    };

    const el = document.querySelector('[' + TARGET_ATTR + '="1"]');
    if (!el) return reply({ ok: false, error: 'target-not-found' });

    const inserter = window.TAS && window.TAS.inserter;
    if (!inserter) return reply({ ok: false, error: 'inserter-missing' });

    try {
      const result = inserter.insert(el, String(detail.text == null ? '' : detail.text));
      reply({ ok: result.ok, strategy: result.strategy, error: result.error });
    } catch (err) {
      reply({ ok: false, error: String(err && err.message) });
    }
  });
})();
