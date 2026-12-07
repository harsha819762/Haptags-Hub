// Agreements: the signature pad on the public signing page, and the PDF upload on a client's page.
(function () {
  'use strict';

  // ---- Signature pad ----
  var form = document.querySelector('[data-sign-form]');
  if (form) {
    var canvas = form.querySelector('[data-signature-pad]');
    var value = form.querySelector('[data-signature-value]');
    var hint = form.querySelector('[data-signature-hint]');
    var error = form.querySelector('[data-signature-error]');
    var ctx = canvas.getContext('2d');
    var drawing = false;
    var inked = 0;
    var last = null;

    ctx.lineWidth = 3;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = '#0b1f4d';

    var point = function (e) {
      var r = canvas.getBoundingClientRect();
      return { x: (e.clientX - r.left) * (canvas.width / r.width), y: (e.clientY - r.top) * (canvas.height / r.height) };
    };
    canvas.addEventListener('pointerdown', function (e) {
      e.preventDefault();
      canvas.setPointerCapture(e.pointerId);
      drawing = true;
      last = point(e);
      ctx.beginPath();
      ctx.arc(last.x, last.y, 1.4, 0, Math.PI * 2);
      ctx.fillStyle = ctx.strokeStyle;
      ctx.fill();
      if (hint) hint.style.display = 'none';
    });
    canvas.addEventListener('pointermove', function (e) {
      if (!drawing) return;
      e.preventDefault();
      var p = point(e);
      ctx.beginPath();
      ctx.moveTo(last.x, last.y);
      ctx.lineTo(p.x, p.y);
      ctx.stroke();
      inked += Math.abs(p.x - last.x) + Math.abs(p.y - last.y);
      last = p;
    });
    ['pointerup', 'pointercancel', 'pointerleave'].forEach(function (t) {
      canvas.addEventListener(t, function () { drawing = false; });
    });
    form.querySelector('[data-signature-clear]').addEventListener('click', function () {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      inked = 0;
      if (hint) hint.style.display = '';
    });
    form.addEventListener('submit', function (e) {
      if (inked < 40) {
        e.preventDefault();
        error.style.display = '';
        canvas.scrollIntoView({ behavior: 'smooth', block: 'center' });
        return;
      }
      value.value = canvas.toDataURL('image/png');
    });
  }

  // ---- Upload on a client's page ----
  var up = document.querySelector('[data-agreement-upload]');
  if (up) {
    up.addEventListener('submit', function (e) {
      e.preventDefault();
      var file = up.querySelector('input[type=file]').files[0];
      var err = up.querySelector('[data-error]');
      var btn = up.querySelector('button[type=submit]');
      err.textContent = '';
      if (!file) { err.textContent = 'Choose the PDF first.'; return; }
      var q = new URLSearchParams();
      ['title', 'number', 'signer_hint', 'sign_box'].forEach(function (n) {
        var el = up.querySelector('[name=' + n + ']');
        if (el && el.value) q.set(n, el.value);
      });
      btn.disabled = true;
      btn.textContent = 'Uploading…';
      fetch(up.getAttribute('data-agreement-upload') + '?' + q.toString(), {
        method: 'POST', credentials: 'same-origin', body: file,
        headers: {
          'content-type': 'application/pdf', accept: 'application/json',
          'x-csrf-token': document.querySelector('meta[name=csrf-token]').content,
          'x-file-name': encodeURIComponent(file.name),
        },
      }).then(function (r) { return r.json().then(function (j) { if (!r.ok) throw new Error(j.error || 'Upload failed'); return j; }); })
        .then(function () { location.hash = 'agreements'; location.reload(); })
        .catch(function (x) { err.textContent = x.message; btn.disabled = false; btn.textContent = 'Upload & create signing link'; });
    });
  }
}());
