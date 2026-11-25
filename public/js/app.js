// Small progressive enhancements. Every form also works without JavaScript.
(function () {
  'use strict';
  var $ = function (s, root) { return (root || document).querySelector(s); };
  var $$ = function (s, root) { return Array.prototype.slice.call((root || document).querySelectorAll(s)); };

  // Installable app: offline shell and fast repeat visits.
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', function () { navigator.serviceWorker.register('/sw.js').catch(function () {}); });
  }

  // Confirm destructive actions.
  document.addEventListener('submit', function (e) {
    var msg = e.target.getAttribute('data-confirm');
    if (msg && !window.confirm(msg)) e.preventDefault();
    var btn = e.target.querySelector('button:not([type=button])');
    if (!e.defaultPrevented && btn) setTimeout(function () { btn.disabled = true; }, 0);
  });

  // Copy one-time secrets.
  $$('[data-copy]').forEach(function (b) {
    b.addEventListener('click', function () {
      var el = $(b.getAttribute('data-copy'));
      if (!el) return;
      navigator.clipboard.writeText(el.textContent.trim()).then(function () { b.textContent = 'Copied'; });
    });
  });

  // Amount chips.
  $$('[data-fill]').forEach(function (wrap) {
    var input = wrap.parentNode.querySelector('[name=' + wrap.getAttribute('data-fill') + ']');
    $$('.chip', wrap).forEach(function (c) {
      c.addEventListener('click', function () { input.value = c.getAttribute('data-value'); input.focus(); });
    });
  });

  // Move money: swap, use all, live quote.
  var moveForm = $('#move-form');
  if (moveForm) {
    var from = $('#from'), to = $('#to'), amount = $('#amount'), quote = $('#quote'), max = $('#max');
    var balances = JSON.parse(max.getAttribute('data-balances') || '{}');
    var timer;
    var refresh = function () {
      clearTimeout(timer);
      if (!amount.value.trim()) { quote.textContent = ''; return; }
      timer = setTimeout(function () {
        var qs = new URLSearchParams({ from: from.value, to: to.value, amount: amount.value });
        fetch('/app/move/quote?' + qs.toString(), { credentials: 'same-origin' })
          .then(function (r) { return r.json(); })
          .then(function (j) { quote.textContent = j.text; quote.classList.toggle('err', !j.ok); })
          .catch(function () {});
      }, 250);
    };
    $('#swap').addEventListener('click', function () { var f = from.value; from.value = to.value; to.value = f; refresh(); });
    max.addEventListener('click', function () {
      var v = balances[from.value] || 0;
      var d = from.value === 'XAU' ? 4 : 2;
      amount.value = (Math.floor(v * Math.pow(10, d)) / Math.pow(10, d)).toString();
      refresh();
    });
    [from, to].forEach(function (el) { el.addEventListener('change', refresh); });
    amount.addEventListener('input', refresh);
  }

  // Rule form: show the fields for the chosen kind and frequency.
  $$('.rule-form').forEach(function (f) {
    $$('input[name=kind]', f).forEach(function (r) { r.addEventListener('change', function () { f.setAttribute('data-kind', r.value); }); });
    var freq = $('select[name=frequency]', f);
    if (freq) {
      f.setAttribute('data-freq', freq.value);
      freq.addEventListener('change', function () { f.setAttribute('data-freq', freq.value); });
    }
  });

  // Statement upload: read the file in the browser and put its text in the form.
  var file = $('#csv-file');
  if (file) {
    file.addEventListener('change', function () {
      var f = file.files && file.files[0];
      if (!f) return;
      if (f.size > 2.5 * 1024 * 1024) { alert('That file is over 2.5 MB. Export a shorter date range.'); return; }
      var tryRead = function (enc) {
        var reader = new FileReader();
        reader.onload = function () {
          var text = String(reader.result || '');
          // Many Turkish bank exports are Windows-1254; fall back if UTF-8 shows replacement characters.
          if (enc === 'utf-8' && text.indexOf('�') !== -1) return tryRead('windows-1254');
          $('#csv-text').value = text;
          file.parentNode.querySelector('span').textContent = f.name;
        };
        reader.readAsText(f, enc);
      };
      tryRead('utf-8');
    });
  }

  // Brand editor: live preview and contrast check.
  var brandForm = $('#brand-form');
  if (brandForm) {
    var preview = $('#preview');
    var lum = function (hex) {
      var c = [1, 3, 5].map(function (i) { var v = parseInt(hex.slice(i, i + 2), 16) / 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
      return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    };
    var ratio = function (a, b) { var x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
    var update = function () {
      $$('input[type=color]', brandForm).forEach(function (i) { preview.style.setProperty(i.getAttribute('data-var'), i.value); });
      var brand = brandForm.color_primary.value;
      preview.style.setProperty('--on-brand', ratio(brand, '#ffffff') >= 4.5 ? '#ffffff' : '#16150F');
      var r = ratio(brandForm.color_ink.value, brandForm.color_paper.value);
      var out = $('#contrast');
      out.textContent = 'Text contrast ' + r.toFixed(1) + ':1' + (r < 4.5 ? '. Too low, pick a darker text or lighter background.' : '');
      out.style.color = r < 4.5 ? '#A3362B' : '';
      $$('[data-bind]', preview).forEach(function (el) { var v = brandForm[el.getAttribute('data-bind')].value; if (v) el.textContent = v; });
    };
    brandForm.addEventListener('input', update);
    update();
  }

  // Install prompt (Android/Chrome). iPhone uses Share → Add to Home Screen.
  var installBtn = $('#install-btn');
  var deferred;
  window.addEventListener('beforeinstallprompt', function (e) {
    e.preventDefault();
    deferred = e;
    if (installBtn) installBtn.hidden = false;
  });
  if (installBtn) {
    installBtn.addEventListener('click', function () {
      if (!deferred) return;
      deferred.prompt();
      deferred.userChoice.finally(function () { deferred = null; installBtn.hidden = true; });
    });
    var standalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone;
    if (standalone) {
      var hint = $('[data-install-hint]');
      if (hint) hint.textContent = 'You are using the installed app.';
    }
  }
})();
