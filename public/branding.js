// Shared by every school-facing page (not the developer page, which is always "ResultPro").
// Everything here depends on the SCHOOL CODE the person typed (and the browser remembers):
//   data-school-name   -> the school's name as text
//   data-school-crest  -> the logo, or the school's initials if no logo has been uploaded
//   data-current-academic -> e.g. "First Term · 2025/2026"
// Before a code is known, the page simply says "ResultPro".
(function () {
  var CODE_KEY = 'resultpro_school_code';
  var CACHE_KEY = 'resultpro_school_cache';
  var baseTitle = document.title;
  var GENERIC = { name: 'ResultPro', email: '', address: '', phone: '', logo_url: null, code: null };

  // Logo sizing. Without a logo the crest is a small coloured badge with initials; with a logo
  // it becomes a plain, taller picture.
  var style = document.createElement('style');
  style.textContent =
    '.has-logo{background:transparent!important;box-shadow:none!important;border-radius:0!important;' +
    'width:auto!important;max-width:200px;height:60px!important;overflow:visible!important}' +
    '.has-logo img{height:100%;width:auto;max-width:200px;object-fit:contain;display:block;margin:0 auto}' +
    '.school-code-status{font-size:12px;font-weight:700;margin:-8px 0 12px;min-height:16px;color:var(--text-soft,#777)}' +
    '.school-code-status.good{color:var(--pass,#2E7D32)}.school-code-status.bad{color:var(--fail,#C62828)}';
  document.head.appendChild(style);

  function escapeHtml(text) {
    return String(text == null ? '' : text).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  window.escapeHtml = window.escapeHtml || escapeHtml;

  function normalize(code) { return String(code || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase(); }
  function storedCode() { try { return normalize(localStorage.getItem(CODE_KEY)); } catch (e) { return ''; } }
  function storeCode(code) { try { if (code) localStorage.setItem(CODE_KEY, code); else localStorage.removeItem(CODE_KEY); } catch (e) { /* private mode */ } }

  window.getSchoolCode = storedCode;
  // "code=GREENFIELD" for the end of a web address, or "" if no school is known yet.
  window.schoolCodeQuery = function () { var c = storedCode(); return c ? 'code=' + encodeURIComponent(c) : ''; };

  function initials(name) {
    return String(name || '').split(/\s+/).filter(Boolean).map(function (w) { return w[0]; }).join('').slice(0, 2).toUpperCase();
  }

  function apply(school) {
    var s = school || GENERIC;
    document.querySelectorAll('[data-school-name]').forEach(function (el) { el.textContent = s.name; });
    document.querySelectorAll('[data-school-crest]').forEach(function (el) {
      if (s.logo_url) {
        el.innerHTML = '<img src="' + escapeHtml(s.logo_url) + '" alt="' + escapeHtml(s.name) + ' logo">';
        el.classList.add('has-logo');
      } else {
        el.textContent = initials(s.name);
        el.classList.remove('has-logo');
      }
    });
    document.title = s.name + ' \u2014 ' + baseTitle;
  }

  // The installable app is named after the school, so its link carries the code.
  function syncManifest() {
    var link = document.querySelector('link[rel="manifest"]');
    if (!link) return;
    var url = new URL(link.getAttribute('href'), window.location.origin);
    var code = storedCode();
    if (code) url.searchParams.set('code', code); else url.searchParams.delete('code');
    link.setAttribute('href', url.pathname + url.search);
  }

  // Show what we remembered from last time straight away, so the name doesn't flash in late.
  window.SCHOOL = null;
  try {
    var cached = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
    if (cached && cached.code && cached.code === storedCode()) { window.SCHOOL = cached.school; apply(cached.school); }
    else apply(null);
  } catch (e) { apply(null); }
  syncManifest();

  // Asks the server for the school behind the remembered code and updates the page.
  window.refreshSchoolBranding = function () {
    var code = storedCode();
    if (!code) { window.SCHOOL = null; apply(null); return Promise.resolve(null); }
    return fetch('/api/school?code=' + encodeURIComponent(code))
      .then(function (r) { return r.status === 404 ? null : r.json(); })
      .then(function (data) {
        if (!data) { storeCode(''); window.SCHOOL = null; apply(null); syncManifest(); return null; } // a code that no longer exists is forgotten
        window.SCHOOL = data.school; apply(data.school);
        try { localStorage.setItem(CACHE_KEY, JSON.stringify({ code: code, school: data.school })); } catch (e) { /* storage full or blocked */ }
        return data.school;
      })
      .catch(function () { return window.SCHOOL || null; });
  };
  window.applySchoolBranding = apply;
  window.schoolReady = window.refreshSchoolBranding();

  // The current term and session of that school. Any element marked data-current-academic is filled.
  window.ACADEMIC = null;
  window.refreshAcademic = function () {
    var code = storedCode();
    if (!code) { window.ACADEMIC = null; return Promise.resolve(null); }
    return fetch('/api/academic?code=' + encodeURIComponent(code))
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (a) {
        if (!a) return null;
        window.ACADEMIC = a;
        document.querySelectorAll('[data-current-academic]').forEach(function (el) {
          el.textContent = a.current_term + ' \u00B7 ' + a.current_session;
        });
        return a;
      })
      .catch(function () { return window.ACADEMIC || null; });
  };
  window.academicReady = window.refreshAcademic();

  // Called when someone types a school code, and after a successful login. Remembers it, shows the
  // school, and tells the page ("resultpro:school") so it can reload anything that depends on the school.
  window.setSchoolCode = function (code) {
    var c = normalize(code);
    storeCode(c);
    syncManifest();
    return Promise.all([window.refreshSchoolBranding(), window.refreshAcademic()]).then(function (res) {
      window.dispatchEvent(new CustomEvent('resultpro:school', { detail: { school: res[0], academic: res[1] } }));
      return res[0];
    });
  };

  // The "School code" box on a login form: capital letters as you type, and the school's name
  // appears underneath as soon as the code is recognised.
  function wireCodeInput(input) {
    var status = document.getElementById('schoolCodeStatus');
    var timer = null;
    function show(text, kind) { if (status) { status.textContent = text; status.className = 'school-code-status' + (kind ? ' ' + kind : ''); } }
    function check(code) {
      show('Checking\u2026', '');
      fetch('/api/school?code=' + encodeURIComponent(code))
        .then(function (r) { return r.status === 404 ? null : r.json(); })
        .then(function (d) {
          if (input.value !== code) return; // they kept typing
          if (!d) { show('School code not found', 'bad'); return; }
          if (!d.accessible) { show('\u26A0\uFE0F ' + d.school.name + ' \u2014 access is currently paused', 'bad'); }
          else show('\u2713 ' + d.school.name, 'good');
          window.setSchoolCode(code);
        })
        .catch(function () { show('', ''); });
    }
    input.value = storedCode();
    if (input.value) window.schoolReady.then(function (s) { if (s && input.value === s.code) show('\u2713 ' + s.name, 'good'); });
    input.addEventListener('input', function () {
      var c = normalize(input.value);
      if (input.value !== c) input.value = c;
      clearTimeout(timer);
      if (c.length < 3) { show('', ''); return; }
      timer = setTimeout(function () { check(c); }, 350);
    });
  }
  window.wireSchoolCodeInput = wireCodeInput;
  document.addEventListener('DOMContentLoaded', function () {
    var box = document.getElementById('schoolCode');
    if (box) wireCodeInput(box);
  });

  // The block at the top of a printed result: logo, school name, address, phone and email.
  window.schoolLetterheadHTML = function (school) {
    var s = school || window.SCHOOL;
    if (!s) return '';
    var contact = [s.address, s.phone ? 'Tel: ' + s.phone : '', s.email]
      .filter(Boolean).map(escapeHtml).join(' &middot; ');
    return '<div class="school-letterhead" style="text-align:center; padding-bottom:10px; margin-bottom:14px; border-bottom:2px solid var(--border, #E5E5E5);">' +
      (s.logo_url
        ? '<img class="school-logo-img" src="' + escapeHtml(s.logo_url) + '" alt="" style="height:60px; max-width:220px; object-fit:contain; display:block; margin:0 auto 6px;">'
        : '') +
      '<p style="font-family:\'Baloo 2\',sans-serif; font-size:18px; font-weight:800; margin:0;">' + escapeHtml(s.name) + '</p>' +
      (contact ? '<p style="font-size:11px; color:var(--text-soft, #777); margin:3px 0 0; line-height:1.5;">' + contact + '</p>' : '') +
      '</div>';
  };
})();
