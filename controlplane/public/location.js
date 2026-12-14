/* The location field of an agent: one box for a city or coordinates. As you type or pick, the place is worked out and shown under the box
 * (the coordinates a city stands for, or the coordinates you typed), so there is nothing else to fill in. The server understands the same
 * things (src/regions.ts placeFromText), so what is shown is what is saved. */
(function () {
  'use strict';
  function plain(t) {
    return String(t || '')
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  }
  var COORD =
    /^(-?\d{1,3}(?:\.\d+)?)\s*°?\s*([NSns])?\s*[,;/\s]\s*(-?\d{1,3}(?:\.\d+)?)\s*°?\s*([EWew])?$/;
  function fmt(lat, lon) {
    return (
      Math.abs(lat).toFixed(2) +
      '°' +
      (lat < 0 ? 'S' : 'N') +
      ', ' +
      Math.abs(lon).toFixed(2) +
      '°' +
      (lon < 0 ? 'W' : 'E')
    );
  }
  function cities() {
    return Array.prototype.map.call(document.querySelectorAll('#cities option'), function (o) {
      return {
        city: o.value,
        key: plain(o.value),
        lat: Number(o.dataset.lat),
        lon: Number(o.dataset.lon),
      };
    });
  }
  function resolve(text) {
    var t = String(text || '').trim();
    if (!t) return { text: '' };
    var m = COORD.exec(t);
    if (m) {
      var lat = Number(m[1]),
        lon = Number(m[3]);
      if (/s/i.test(m[2] || '')) lat = -Math.abs(lat);
      if (/w/i.test(m[4] || '')) lon = -Math.abs(lon);
      if (Math.abs(lat) > 90 || Math.abs(lon) > 180)
        return { text: 'Latitude is from -90 to 90 and longitude from -180 to 180.', bad: true };
      return { text: 'Coordinates ' + fmt(lat, lon) };
    }
    var list = cities(),
      first = plain(t.split(',')[0]),
      hit = list.filter(function (c) {
        return c.key === plain(t) || c.key === first;
      })[0];
    if (!hit && first.length >= 3) {
      var near = list.filter(function (c) {
        return c.key.indexOf(first) === 0;
      });
      if (near.length === 1) hit = near[0];
      else if (near.length > 1)
        return {
          text:
            'Keep typing, or pick one: ' +
            near
              .slice(0, 4)
              .map(function (c) {
                return c.city;
              })
              .join(', ') +
            (near.length > 4 ? '…' : ''),
          bad: false,
        };
    }
    return hit
      ? { text: hit.city + ' · ' + fmt(hit.lat, hit.lon) }
      : {
          text: 'Not a city we know. Pick one from the list, or type coordinates like 50.11, 8.68.',
          bad: true,
        };
  }
  function show(input) {
    var hint = input.parentNode.querySelector('[data-place-hint]');
    if (!hint) return;
    var r = resolve(input.value);
    hint.textContent = r.text;
    hint.classList.toggle('bad', !!r.bad);
    input.setCustomValidity(r.bad ? r.text : '');
  }
  document.addEventListener('input', function (e) {
    if (e.target && e.target.matches && e.target.matches('input[data-place]')) show(e.target);
  });
  window.VantageProbePlace = { resolve: resolve };
})();
