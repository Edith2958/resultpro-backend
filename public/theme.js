// Light / dark mode. Opens in whatever the phone is set to, and remembers the person's own choice.
// This file sits in the <head> so the right colours are in place before the page is drawn.
(function () {
  var KEY = 'resultpro_theme';
  var root = document.documentElement;

  function systemDark() {
    return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  }
  function saved() { try { return localStorage.getItem(KEY); } catch (e) { return null; } }
  function current() { return saved() || (systemDark() ? 'dark' : 'light'); }

  function paint(theme) {
    root.setAttribute('data-theme', theme);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', theme === 'dark' ? '#131F24' : '#58CC02');
    var btn = document.getElementById('themeToggle');
    if (btn) {
      btn.textContent = theme === 'dark' ? '\u2600\uFE0F' : '\uD83C\uDF19';
      btn.setAttribute('aria-label', theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode');
      btn.title = theme === 'dark' ? 'Light mode' : 'Dark mode';
    }
  }

  paint(current());

  document.addEventListener('DOMContentLoaded', function () {
    var btn = document.createElement('button');
    btn.id = 'themeToggle';
    btn.type = 'button';
    btn.className = 'theme-toggle';
    btn.addEventListener('click', function () {
      var next = root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
      try { localStorage.setItem(KEY, next); } catch (e) { /* private mode: it still works for this visit */ }
      paint(next);
    });
    document.body.appendChild(btn);
    paint(current());
  });

  // If the person never chose, follow the phone when it switches (for example at sunset).
  if (window.matchMedia) {
    var mq = window.matchMedia('(prefers-color-scheme: dark)');
    var follow = function () { if (!saved()) paint(current()); };
    if (mq.addEventListener) mq.addEventListener('change', follow);
  }
})();
