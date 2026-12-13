/* A multiple <select data-picker> as a dropdown of checkboxes. The select stays where it is (hidden) and stays the source of truth, so
   whatever listens to it keeps working. Options carry data-unit: measures in different units cannot share one chart, so choosing one
   of another unit switches to that unit instead of mixing them. Without the script the select is usable as it is. */
(function () {
  // Percentages mean different things on different charts: loss on the network chart, a share of runs on the performance chart.
  // The select says which (data-pct-label); a chart whose percentages are loss lists them first, as it opens on them.
  function unitsFor(sel) {
    var label = sel.getAttribute('data-pct-label') || 'Percent';
    var pct = ['pct', label];
    var rest = [
      ['ms', 'Times'],
      ['count', 'Counts'],
      ['score', 'Scores'],
    ];
    return label === 'Loss' ? [pct].concat(rest) : rest.slice(0, 2).concat([pct], rest.slice(2));
  }
  var DEFAULT_MAX = 10;

  function build(sel) {
    if (sel.__msel) return;
    sel.__msel = true;
    var MAX = Number(sel.getAttribute('data-max')) || DEFAULT_MAX;
    var opts = [].slice.call(sel.options);
    var wrap = document.createElement('details');
    wrap.className = 'msel';
    var sum = document.createElement('summary');
    sum.setAttribute('aria-haspopup', 'listbox');
    var box = document.createElement('div');
    box.className = 'mselbox';
    box.setAttribute('role', 'group');
    var note = document.createElement('p');
    note.className = 'mut mselnote';
    note.hidden = true;
    var boxes = [];

    unitsFor(sel).forEach(function (u) {
      var mine = opts.filter(function (o) {
        return (o.getAttribute('data-unit') || 'ms') === u[0];
      });
      if (!mine.length) return;
      var h = document.createElement('div');
      h.className = 'mselh';
      h.textContent = u[1];
      box.appendChild(h);
      mine.forEach(function (o) {
        var l = document.createElement('label');
        var c = document.createElement('input');
        c.type = 'checkbox';
        c.checked = o.selected;
        c.defaultChecked = o.selected; // what it starts as is not a change: the page refreshes itself while nobody has changed anything
        c.value = o.value;
        l.appendChild(c);
        l.appendChild(document.createTextNode(' ' + o.textContent));
        box.appendChild(l);
        boxes.push({ c: c, o: o, unit: u[0] });
        c.addEventListener('change', function () {
          changed({ c: c, o: o, unit: u[0] });
        });
      });
    });
    var limit = document.createElement('p');
    limit.className = 'mut mselcount';
    box.insertBefore(limit, box.firstChild);
    box.appendChild(note);

    function chosen() {
      return boxes.filter(function (b) {
        return b.c.checked;
      });
    }
    function label() {
      limit.textContent =
        chosen().length +
        ' of ' +
        MAX +
        ' selected. A chart shows up to ' +
        MAX +
        ' measures at a time, all in the same unit.';
      var on = chosen().map(function (b) {
        return b.o.textContent;
      });
      sum.textContent =
        on.length <= 2
          ? on.join(', ')
          : on.slice(0, 2).join(', ') + ' and ' + (on.length - 2) + ' more';
    }
    // a script that changed the options (Compare locations) says so, and the boxes follow
    sel.addEventListener('msel:refresh', function () {
      boxes.forEach(function (b) {
        b.c.checked = b.o.selected;
      });
      label();
    });
    function sync() {
      boxes.forEach(function (b) {
        b.o.selected = b.c.checked;
      });
      label();
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    }
    function changed(b) {
      note.hidden = true;
      if (b.c.checked) {
        // a different unit cannot share the chart: what was chosen in the other unit is let go
        var others = chosen().filter(function (x) {
          return x.unit !== b.unit;
        });
        if (others.length) {
          others.forEach(function (x) {
            x.c.checked = false;
          });
          note.textContent =
            'These are in a different unit from what was shown, so the chart switched to them.';
          note.hidden = false;
        }
        if (chosen().length > MAX) {
          b.c.checked = false;
          note.textContent =
            'That is the most a chart shows: ' + MAX + '. Clear one first to add another.';
          note.hidden = false;
        }
      }
      // something is always shown
      if (!chosen().length) {
        b.c.checked = true;
        note.textContent = 'The chart always shows something. Choose another measure first.';
        note.hidden = false;
      }
      sync();
    }

    wrap.appendChild(sum);
    wrap.appendChild(box);
    sel.hidden = true;
    sel.parentNode.insertBefore(wrap, sel.nextSibling);
    var lab = document.querySelector('label[for="' + sel.id + '"]');
    if (lab) {
      sum.id = sel.id + '-sum';
      lab.addEventListener('click', function (e) {
        e.preventDefault();
        wrap.open = !wrap.open;
      });
    }
    // closes when something else is chosen or the Escape key is pressed
    document.addEventListener('click', function (e) {
      if (wrap.open && !wrap.contains(e.target) && !(lab && lab.contains(e.target)))
        wrap.open = false;
    });
    wrap.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        wrap.open = false;
        sum.focus();
      }
    });
    label();
  }

  function all() {
    [].forEach.call(document.querySelectorAll('select[multiple][data-picker]'), build);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', all);
  else all();
})();
