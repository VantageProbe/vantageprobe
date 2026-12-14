/* Runs in each page while a recording is on: the shared watcher (watch.js) does the looking, this carries its steps to the extension. */
(function () {
  'use strict';
  var recording = false;
  var watcher = self.__vantageprobeWatch({
    enabled: function () { return recording; },
    send: function (step) {
      try { chrome.runtime.sendMessage({ type: 'step', step: step, url: location.href }); } catch (e) { /* extension reloaded: the page keeps working */ }
    },
  });

  chrome.runtime.onMessage.addListener(function (msg, _s, reply) {
    if (msg.type === 'assert-visible') watcher.assertVisible();
    if (msg.type === 'assert-text') watcher.assertText();
    if (/^assert-(enabled|disabled|checked|unchecked|value|selected|populated|loaded)$/.test(msg.type)) watcher.assertState(msg.type.slice(7));
    if (msg.type === 'flush') watcher.flush();
    if (msg.type === 'state') { recording = !!msg.recording; watcher.reset(); }
    reply && reply({ ok: true });
  });

  chrome.runtime.sendMessage({ type: 'hello' }, function (r) { if (r) recording = !!r.recording; });
})();
