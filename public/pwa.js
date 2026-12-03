// Makes the school pages installable. Not loaded on the developer page, which is not part of the app.
(function () {
  // 1. The service worker (what lets a phone offer "install").
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('/sw.js').catch(function () { /* the site works fine without it */ });
    });
  }

  var standalone = (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || window.navigator.standalone === true;
  if (standalone) return; // already running as an installed app — nothing to offer

  function style(el, css) { el.style.cssText = css; }

  // 2. Android / Chrome: a small "Install app" button, shown only when the phone says it can install.
  var deferred = null;
  window.addEventListener('beforeinstallprompt', function (event) {
    event.preventDefault();
    deferred = event;
    if (document.getElementById('installChip')) return;
    var chip = document.createElement('button');
    chip.id = 'installChip';
    chip.type = 'button';
    chip.className = 'install-chip';
    chip.textContent = '\uD83D\uDCF2 Install app';
    style(chip, 'position:fixed; left:12px; bottom:12px; z-index:50; padding:10px 16px; border:none; border-radius:999px;' +
      'background:#58CC02; color:#fff; font-weight:700; font-size:13px; cursor:pointer; box-shadow:0 3px 0 #46A302; font-family:inherit;');
    chip.addEventListener('click', function () {
      if (!deferred) return;
      deferred.prompt();
      deferred.userChoice.then(function () { deferred = null; chip.remove(); });
    });
    document.body.appendChild(chip);
  });
  window.addEventListener('appinstalled', function () {
    var chip = document.getElementById('installChip');
    if (chip) chip.remove();
  });

  // 3. iPhone / iPad (Safari has no install button): show how to do it, once, and let them dismiss it.
  var ua = window.navigator.userAgent;
  var iOS = /iphone|ipad|ipod/i.test(ua) && !window.MSStream;
  var safari = /safari/i.test(ua) && !/crios|fxios|edgios/i.test(ua);
  var dismissed = false;
  try { dismissed = !!localStorage.getItem('resultpro_ios_hint'); } catch (e) { /* ignore */ }
  if (iOS && safari && !dismissed) {
    document.addEventListener('DOMContentLoaded', function () {
      var hint = document.createElement('div');
      hint.className = 'ios-hint';
      style(hint, 'position:fixed; left:12px; right:12px; bottom:12px; z-index:50; padding:12px 14px; border-radius:14px;' +
        'background:#1E2B33; color:#fff; font-size:13px; line-height:1.4; display:flex; gap:10px; align-items:center;');
      var text = document.createElement('span');
      text.style.flex = '1';
      text.textContent = 'Install this app: tap the Share button, then \u201CAdd to Home Screen\u201D.';
      var close = document.createElement('button');
      close.type = 'button';
      close.textContent = '\u2715';
      close.setAttribute('aria-label', 'Dismiss');
      style(close, 'border:none; background:transparent; color:#fff; font-size:16px; cursor:pointer; padding:4px 8px;');
      close.addEventListener('click', function () {
        try { localStorage.setItem('resultpro_ios_hint', '1'); } catch (e) { /* ignore */ }
        hint.remove();
      });
      hint.appendChild(text);
      hint.appendChild(close);
      document.body.appendChild(hint);
    });
  }
})();
