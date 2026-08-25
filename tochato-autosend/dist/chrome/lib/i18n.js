/**
 * i18n.js — applies _locales strings to any element carrying data-i18n
 * (design section 15: no hard-coded UI strings in code).
 *
 * The HTML keeps English text inline as the fallback, so the pages stay
 * readable and testable even if the i18n API is unavailable.
 */
(function (root, factory) {
  const api = factory(root.TAS && root.TAS.env);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.TAS = Object.assign(root.TAS || {}, { i18n: api });
})(typeof globalThis !== 'undefined' ? globalThis : self, function (env) {
  function t(key, substitutions) {
    try {
      const value = env.ext.i18n.getMessage(key, substitutions);
      return value || '';
    } catch (_) {
      return '';
    }
  }

  function apply(rootNode) {
    const scope = rootNode || document;
    scope.querySelectorAll('[data-i18n]').forEach((el) => {
      const value = t(el.dataset.i18n);
      if (value) el.textContent = value;
    });
    scope.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
      const value = t(el.dataset.i18nPlaceholder);
      if (value) el.setAttribute('placeholder', value);
    });
    scope.querySelectorAll('[data-i18n-title]').forEach((el) => {
      const value = t(el.dataset.i18nTitle);
      if (value) el.setAttribute('title', value);
    });
  }

  return { t, apply };
});
