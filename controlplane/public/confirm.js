/* Asking before something is removed. A form or button with data-confirm shows a VantageProbe dialog instead of the browser's own pop-up:
     data-confirm="What will happen"   data-confirm-title="Delete this check?"   data-confirm-ok="Delete"   data-confirm-tone="danger"
   Cancel and the Escape key close it, and nothing is sent. The dialog is the page's own, so it follows the theme and cannot be blocked. */
(function () {
  var dlg;
  function build() {
    dlg = document.createElement('dialog');
    dlg.className = 'cdlg';
    dlg.setAttribute('aria-labelledby', 'cdlg-title');
    dlg.setAttribute('aria-describedby', 'cdlg-text');
    dlg.innerHTML =
      '<form method="dialog"><h2 id="cdlg-title"></h2><p id="cdlg-text"></p>' +
      '<div class="cdlg-acts"><button type="submit" value="cancel" class="btn" id="cdlg-no">Cancel</button>' +
      '<button type="submit" value="ok" class="btn" id="cdlg-yes"></button></div></form>';
    document.body.appendChild(dlg);
    // a click on the dimmed area outside the box is a cancel
    dlg.addEventListener('click', function (e) {
      if (e.target === dlg) dlg.close('cancel');
    });
  }
  function ask(src, then) {
    var d = src.dataset || src;
    if (!dlg) build();
    var danger = d.confirmTone !== 'plain';
    dlg.querySelector('#cdlg-title').textContent = d.confirmTitle || 'Are you sure?';
    dlg.querySelector('#cdlg-text').textContent = d.confirm || d.message || '';
    var yes = dlg.querySelector('#cdlg-yes');
    yes.textContent = d.confirmOk || 'Confirm';
    yes.className = 'btn ' + (danger ? 'dng-solid' : 'pri');
    dlg.onclose = function () {
      if (dlg.returnValue === 'ok') then();
    };
    dlg.returnValue = '';
    dlg.showModal();
    // the safe choice has focus first, so a stray Enter does not delete anything
    dlg.querySelector(danger ? '#cdlg-no' : '#cdlg-yes').focus();
  }
  // For a script that has its own question to ask: vantageprobeConfirm({ title, message, ok, tone }, function () { ...go ahead... })
  window.vantageprobeConfirm = function (o, then) {
    ask({ confirmTitle: o.title, confirm: o.message, confirmOk: o.ok, confirmTone: o.tone }, then);
  };
  function submitWith(form, button) {
    form.dataset.confirmed = '1';
    try {
      form.requestSubmit(button || undefined);
    } catch (e) {
      form.submit();
    }
    setTimeout(function () {
      delete form.dataset.confirmed;
    }, 0);
  }
  document.addEventListener(
    'click',
    function (e) {
      var b = e.target.closest && e.target.closest('button[data-confirm],input[data-confirm]');
      if (!b || !b.form || (b.type && b.type !== 'submit')) return;
      e.preventDefault();
      ask(b, function () {
        submitWith(b.form, b);
      });
    },
    true,
  );
  document.addEventListener(
    'submit',
    function (e) {
      var f = e.target;
      if (!f || !f.dataset || !f.dataset.confirm || f.dataset.confirmed) return;
      e.preventDefault();
      ask(f, function () {
        submitWith(f, e.submitter);
      });
    },
    true,
  );
})();
