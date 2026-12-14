/* Keeps the recording (steps, which tab) in storage so it survives the service worker sleeping and pages navigating. */
const KEY = 'recording';
const load = async () => (await chrome.storage.session.get(KEY))[KEY] || { recording: false, tabId: null, steps: [], base: '' };
const save = (r) => chrome.storage.session.set({ [KEY]: r });
const badge = (r) => { chrome.action.setBadgeText({ text: r.recording ? String(r.steps.length || 'REC') : '' }); chrome.action.setBadgeBackgroundColor({ color: '#d92d20' }); };
const tell = (tabId, msg) => chrome.tabs.sendMessage(tabId, msg).catch(() => undefined);

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({ id: 'assert-visible', title: 'VantageProbe: check this is visible', contexts: ['all'] });
  chrome.contextMenus.create({ id: 'assert-text', title: 'VantageProbe: check this text appears', contexts: ['selection'] });
  for (const [k, t] of [['enabled', 'is enabled'], ['disabled', 'is disabled'], ['checked', 'is ticked'], ['unchecked', 'is not ticked'], ['value', 'has this value'], ['selected', 'has this option selected'], ['populated', 'has data in it (a table or list)'], ['loaded', 'shows a value once it has loaded']])
    chrome.contextMenus.create({ id: 'assert-' + k, title: 'VantageProbe: check this ' + t, contexts: ['all'] });
});
chrome.contextMenus.onClicked.addListener(async (info, tab) => { const r = await load(); if (r.recording && tab && tab.id === r.tabId) tell(tab.id, { type: info.menuItemId }); });

// Steps can arrive within milliseconds of each other (a key press, then the click it causes). Handle one message at a time so none overwrite another.
let queue = Promise.resolve();
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  queue = queue.then(async () => {
    const r = await load();
    if (msg.type === 'hello') return reply({ recording: r.recording && sender.tab && sender.tab.id === r.tabId });
    if (msg.type === 'step' && r.recording && sender.tab && sender.tab.id === r.tabId) { r.steps.push(msg.step); await save(r); badge(r); return reply({ ok: true }); }
    if (msg.type === 'get') return reply(r);
    if (msg.type === 'start') {
      const next = { recording: true, tabId: msg.tabId, steps: msg.url ? [{ action: 'goto', name: 'Open the page', value: msg.url }] : [], base: msg.url ? new URL(msg.url).origin : '' };
      await save(next); badge(next); await tell(msg.tabId, { type: 'state', recording: true }); return reply(next);
    }
    if (msg.type === 'stop') { r.recording = false; await save(r); badge(r); if (r.tabId != null) await tell(r.tabId, { type: 'state', recording: false }); return reply(r); }
    if (msg.type === 'remove') { r.steps.splice(msg.index, 1); await save(r); badge(r); return reply(r); }
    if (msg.type === 'clear') { const n = { recording: false, tabId: null, steps: [], base: '' }; await save(n); badge(n); return reply(n); }
    reply({});
  }).catch(() => reply({}));
  return true;   // answered asynchronously
});
