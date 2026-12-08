/**
 * What Framework — Theme Toggle
 * Dark/light mode with localStorage persistence + system preference detection
 */
(function () {
  const STORAGE_KEY = 'what-theme';

  function getPreferred() {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored === 'light' || stored === 'dark') return stored;
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }

  function apply(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem(STORAGE_KEY, theme);
  }

  // Apply immediately (before paint)
  apply(getPreferred());

  // Wire up toggle buttons and accessible version switcher once DOM is ready
  function init() {
    document.querySelectorAll('.theme-toggle').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var current = document.documentElement.getAttribute('data-theme') || 'dark';
        apply(current === 'dark' ? 'light' : 'dark');
      });
    });

    var switchers = document.querySelectorAll('[data-version-switcher]');
    switchers.forEach(function (el) {
      el.addEventListener('keydown', function (e) {
        if (e.key === 'Escape' && el.open) {
          el.open = false;
          var trigger = el.querySelector('summary');
          if (trigger) trigger.focus();
        }
      });
    });
    if (switchers.length) {
      document.addEventListener('click', function (e) {
        switchers.forEach(function (el) {
          if (el.open && !el.contains(e.target)) el.open = false;
        });
      });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  // Listen for system preference changes
  window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', function (e) {
    if (!localStorage.getItem(STORAGE_KEY)) {
      apply(e.matches ? 'light' : 'dark');
    }
  });
})();
