// Loaded on the staff pages. If the server says the login has ended (it was too long ago, or the
// password was reset, or the account was removed), say so once and go back to the login screen.
(function () {
  var realFetch = window.fetch.bind(window);
  var told = false;

  function sessionEnded() {
    if (told) return;
    told = true;
    alert('Your session has ended. Please log in again.');
    window.location.reload();
  }

  window.fetch = function (input, init) {
    return realFetch(input, init).then(function (res) {
      try {
        var url = typeof input === 'string' ? input : (input && input.url) || '';
        // Wrong-password answers also use 401, so only the "please log in" answer counts here.
        if (res.status === 401 && /\/api\//.test(url) && !/\/login(\?|$)/.test(url)) {
          res.clone().json().then(function (d) { if (d && d.login_required) sessionEnded(); }).catch(function () {});
        }
      } catch (e) { /* never let this get in the way of the page */ }
      return res;
    });
  };
})();
