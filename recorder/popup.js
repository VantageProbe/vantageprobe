const $ = (id) => document.getElementById(id);
const send = (m) => chrome.runtime.sendMessage(m);
const say = (t) => { $('msg').textContent = t; };

function stepsOut(r) {
  if (!$('base').checked || !r.base) return r.steps;
  return r.steps.map((s) => (s.action === 'goto' && s.value && s.value.startsWith(r.base) ? { ...s, value: '{{var.baseUrl}}' + s.value.slice(r.base.length) } : s));
}
function b64(o) { return btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(o)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }

async function render() {
  const r = await send({ type: 'get' });
  $('rec').textContent = r.recording ? 'Stop recording' : 'Start recording this tab';
  $('rec').classList.toggle('rec', r.recording); $('clear').hidden = !r.steps.length || r.recording;
  const ol = $('steps'); ol.textContent = '';
  r.steps.forEach((s, i) => {
    const li = document.createElement('li'), d = document.createElement('div'), b = document.createElement('b'), sp = document.createElement('span'), x = document.createElement('button');
    b.textContent = `${i + 1}. ${s.name || s.action}`; sp.textContent = (s.targets && s.targets[0] ? s.targets[0] : '') + (s.value && s.action !== 'goto' ? ` ← ${s.value}` : s.value ? s.value : '');
    x.textContent = '×'; x.setAttribute('aria-label', `Remove step ${i + 1}`); x.onclick = async () => { await send({ type: 'remove', index: i }); render(); };
    d.append(b, sp); li.append(d, x); ol.append(li);
  });
  $('open').disabled = $('copy').disabled = !r.steps.length;
  return r;
}

$('rec').onclick = async () => {
  const r = await send({ type: 'get' });
  if (r.recording) {
    // what is typed and not yet left is recorded before the recording stops (the page is asked, and its answer is given a moment to be stored)
    if (r.tabId != null) await chrome.tabs.sendMessage(r.tabId, { type: 'flush' }).catch(() => undefined);
    await new Promise((ok) => setTimeout(ok, 200));
    await send({ type: 'stop' });
  }
  else { const [tab] = await chrome.tabs.query({ active: true, currentWindow: true }); if (!tab || !/^https?:/.test(tab.url || '')) return say('Open a web page (http or https) in this tab first.'); await send({ type: 'start', tabId: tab.id, url: tab.url }); }
  say(''); render();
};
$('clear').onclick = async () => { await send({ type: 'clear' }); render(); };
$('copy').onclick = async () => { const r = await send({ type: 'get' }); await navigator.clipboard.writeText(JSON.stringify(stepsOut(r), null, 2)); say('Copied. Paste it into the editor with Import steps.'); };
$('open').onclick = async () => {
  const r = await send({ type: 'get' }); const s = $('server').value.trim().replace(/\/$/, '');
  if (!/^https?:\/\//.test(s)) return say('Enter your VantageProbe address first.');
  await chrome.storage.local.set({ server: s });
  // the steps travel in the address fragment, which the browser never sends to any server
  chrome.tabs.create({ url: `${s}/tests/builder#recording=${b64(stepsOut(r))}` });
};
$('base').onchange = render;
chrome.storage.local.get('server').then((v) => { if (v.server) $('server').value = v.server; });
render();
