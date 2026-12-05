// Legal pages: "Privacy & data" buttons open the Floats ID privacy panel (same one as in the games).
(function () {
  'use strict';
  document.addEventListener('click', function (e) {
    var b = e.target.closest && e.target.closest('[data-open-privacy]');
    if (!b) return;
    e.preventDefault();
    if (window.Floats && window.Floats.privacy) window.Floats.privacy.open();
    else location.href = '../';
  });
})();
