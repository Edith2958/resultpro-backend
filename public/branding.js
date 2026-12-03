// Shared by every school-facing page (not the developer page, which is always "ResultPro").
// Loads the school's name and logo from the server and puts them wherever a page has:
//   data-school-name   -> the school's name as text
//   data-school-crest  -> the logo, or the school's initials if no logo has been uploaded
// It also provides window.schoolLetterheadHTML() for the top of printed results.
(function () {
  var CACHE_KEY = 'resultpro_school';
  var baseTitle = document.title;

  // Logo sizing. Without a logo the crest is a small coloured badge with initials; with a logo
  // it becomes a plain, taller picture.
  var style = document.createElement('style');
  style.textContent =
    '.has-logo{background:transparent!important;box-shadow:none!important;border-radius:0!important;' +
    'width:auto!important;max-width:200px;height:60px!important;overflow:visible!important}' +
    '.has-logo img{height:100%;width:auto;max-width:200px;object-fit:contain;display:block;margin:0 auto}';
  document.head.appendChild(style);

  function escapeHtml(text) {
    return String(text == null ? '' : text).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  window.escapeHtml = window.escapeHtml || escapeHtml;

  function initials(name) {
    return String(name || '')
      .split(/\s+/).filter(Boolean).map(function (w) { return w[0]; })
      .join('').slice(0, 2).toUpperCase();
  }

  function apply(school) {
    if (!school) return;
    window.SCHOOL = school;
    document.querySelectorAll('[data-school-name]').forEach(function (el) { el.textContent = school.name; });
    document.querySelectorAll('[data-school-crest]').forEach(function (el) {
      if (school.logo_url) {
        el.innerHTML = '<img src="' + escapeHtml(school.logo_url) + '" alt="' + escapeHtml(school.name) + ' logo">';
        el.classList.add('has-logo');
      } else {
        el.textContent = initials(school.name);
        el.classList.remove('has-logo');
      }
    });
    document.title = school.name + ' \u2014 ' + baseTitle;
  }

  // Show what we remembered from last time straight away, so the name doesn't flash in late.
  try {
    var cached = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
    if (cached) apply(cached);
  } catch (e) { /* no cache yet — fine */ }

  // Asks the server for the latest details and updates the page. The exam office page calls this
  // right after saving, so the change shows immediately.
  window.refreshSchoolBranding = function () {
    return fetch('/api/school')
      .then(function (r) { return r.json(); })
      .then(function (data) {
        apply(data.school);
        try { localStorage.setItem(CACHE_KEY, JSON.stringify(data.school)); } catch (e) { /* storage full or blocked */ }
        return data.school;
      })
      .catch(function () { return window.SCHOOL || null; });
  };
  window.schoolReady = window.refreshSchoolBranding();

  // The current term and session, set by the exam office. Any element marked data-current-academic
  // is filled with e.g. "First Term · 2025/2026". Pages use window.ACADEMIC to pre-select their boxes.
  window.refreshAcademic = function () {
    return fetch('/api/academic')
      .then(function (r) { return r.json(); })
      .then(function (a) {
        window.ACADEMIC = a;
        document.querySelectorAll('[data-current-academic]').forEach(function (el) {
          el.textContent = a.current_term + ' \u00B7 ' + a.current_session;
        });
        return a;
      })
      .catch(function () { return window.ACADEMIC || null; });
  };
  window.academicReady = window.refreshAcademic();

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
