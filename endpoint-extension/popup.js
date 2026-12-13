/* The popup: what the team chose, which of it this browser has been allowed to see, and the buttons that ask. A browser only grants a permission
   in answer to a click, so the asking happens here. */
var $ = function (id) { return document.getElementById(id); };

async function bridgePort() {
  var s = await chrome.storage.local.get('bridgePort');
  return Number(s.bridgePort) > 0 ? Number(s.bridgePort) : 17621;
}

async function draw() {
  var state = $('state'),
    list = $('apps');
  list.textContent = '';
  var st = null;
  try {
    var r = await AppCore.bridgeFetch('http://127.0.0.1:' + (await bridgePort()) + '/v1/status', { cache: 'no-store' });
    st = r.ok ? await r.json() : null;
  } catch (e) {}
  if (!st || st.agent !== 'vantageprobe-endpoint') {
    state.className = 'bad';
    state.textContent = 'The VantageProbe agent is not running on this computer (or it is too old to talk to this extension). Nothing is measured until it is.';
    $('all').hidden = true;
    return;
  }
  var domains = (st.domains || []).map(AppCore.normalizeDomain).filter(Boolean);
  if (!domains.length) {
    state.className = '';
    state.textContent = 'Connected to the VantageProbe agent. Your team has not chosen any apps yet.';
    $('all').hidden = true;
    return;
  }
  var pending = [];
  for (var i = 0; i < domains.length; i++) {
    var d = domains[i],
      origins = AppCore.originPatterns(d),
      ok = await chrome.permissions.contains({ origins: origins });
    var li = document.createElement('li'),
      name = document.createElement('b');
    name.textContent = d;
    li.appendChild(name);
    var mut = document.createElement('span');
    mut.className = 'mut';
    mut.textContent = ok ? 'measuring' : 'not allowed';
    li.appendChild(mut);
    var b = document.createElement('button');
    b.textContent = ok ? 'Stop' : 'Allow';
    b.addEventListener('click', (function (o, granted) {
      return async function () {
        if (granted) await chrome.permissions.remove({ origins: o });
        else await chrome.permissions.request({ origins: o });
        draw();
      };
    })(origins, ok));
    li.appendChild(b);
    list.appendChild(li);
    if (!ok) pending = pending.concat(origins);
  }
  var any = domains.length > pending.length ? true : false;
  state.className = any ? 'ok' : '';
  state.textContent = any ? 'Measuring the apps you allowed.' : 'Connected to the VantageProbe agent. Allow an app below to start.';
  var all = $('all');
  all.hidden = !pending.length;
  all.onclick = async function () {
    await chrome.permissions.request({ origins: pending });
    draw();
  };
}
draw();
