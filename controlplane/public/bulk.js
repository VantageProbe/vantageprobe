/* Lists whose rows can be narrowed, chosen and acted on together (checks, alert rules).

     <input data-filter="tr.rulerow">  shows only the rows whose data-text has these letters. A row that is hidden is not chosen any more, so
                                nothing happens to one that nobody sees.
     <form id="bulk" data-bulk="check|checks" data-gone="What deleting them means.">  what is done with the chosen rows. Their boxes belong to it
                                (name="ids", form="bulk"), so exactly the ticked ones are sent.
     <span data-bulkcount>      how many are chosen; a form that counts shows with the first of them
     <select data-bulkdo>       the action. An option with data-needs="text" shows the field that says data-need="text"
     <input data-bulkall="bulk">  ticks every row that shows

   Rows come and go while the page is open (pulse.js), so they are looked up when they are needed. */
(function () {
  'use strict';
  var d = document;

  function list(nodes) {
    return Array.prototype.slice.call(nodes);
  }
  function boxes(form) {
    return list(form.elements).filter(function (e) {
      return e.name === 'ids';
    });
  }
  function chosen(form) {
    return boxes(form).filter(function (b) {
      return b.checked;
    });
  }
  function shown(form) {
    return boxes(form).filter(function (b) {
      return !b.closest('[hidden]');
    });
  }

  function narrow() {
    d.querySelectorAll('[data-filter]').forEach(function (field) {
      var wanted = field.value.trim().toLowerCase();
      d.querySelectorAll(field.getAttribute('data-filter')).forEach(function (row) {
        row.hidden = row.getAttribute('data-text').indexOf(wanted) < 0;
        var box = row.querySelector('[name=ids]');
        if (box && row.hidden) box.checked = false;
      });
    });
  }
  function show(form) {
    var n = chosen(form).length,
      count = form.querySelector('[data-bulkcount]'),
      all = d.querySelector('[data-bulkall="' + form.id + '"]'),
      needs = form.querySelector('[data-bulkdo]').selectedOptions[0].getAttribute('data-needs');
    if (count) {
      count.textContent = n;
      form.hidden = !n;
    }
    if (all) {
      all.checked = n > 0 && n === shown(form).length;
      all.indeterminate = n > 0 && !all.checked;
    }
    form.querySelectorAll('[data-need]').forEach(function (field) {
      field.hidden = field.disabled = field.getAttribute('data-need') !== needs;
    });
  }
  function refresh() {
    narrow();
    d.querySelectorAll('form[data-bulk]').forEach(show);
  }

  d.addEventListener('change', function (e) {
    var all = e.target.getAttribute('data-bulkall'),
      form = all ? d.getElementById(all) : e.target.form;
    if (!form || !form.matches('[data-bulk]')) return;
    if (all)
      shown(form).forEach(function (b) {
        b.checked = e.target.checked;
      });
    show(form);
  });
  d.addEventListener('input', function (e) {
    if (e.target.hasAttribute('data-filter')) refresh();
  });
  d.addEventListener('submit', function (e) {
    var form = e.target;
    if (!form.matches('[data-bulk]') || form.dataset.sure) return;
    var action = form.querySelector('[data-bulkdo]').value,
      n = chosen(form).length,
      what = form.getAttribute('data-bulk').split('|')[n === 1 ? 0 : 1];
    if (action !== 'delete' && action && n) return;
    e.preventDefault();
    if (!action || !n) return;
    window.vantageprobeConfirm(
      {
        title: 'Delete ' + n + ' ' + what + '?',
        message: form.getAttribute('data-gone'),
        ok: 'Delete',
      },
      function () {
        form.dataset.sure = '1';
        form.requestSubmit();
        delete form.dataset.sure;
      },
    );
  });
  d.addEventListener('pulse:updated', refresh);
  refresh();
})();
