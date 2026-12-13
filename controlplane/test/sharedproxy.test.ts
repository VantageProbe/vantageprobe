import assert from 'node:assert/strict';
import { test } from 'node:test';
import { jobConfig } from '../src/browsersettings';
import { settingsOrigin } from '../src/settingsorigin';

const team = { pw_proxy: 'http://team:3128', pw_locale: 'de-DE' };

test('http and api checks use the team proxy unless they name their own', () => {
  for (const t of ['http', 'api']) {
    assert.equal(jobConfig(t, {}, team).proxy, 'http://team:3128');
    assert.equal(jobConfig(t, { proxy: 'http://own:1' }, team).proxy, 'http://own:1');
    assert.equal(jobConfig(t, { proxy: 'direct' }, team).proxy, 'direct');
  }
  assert.equal(jobConfig('http', {}, null).proxy, undefined);
});

test('other check types never get the proxy', () => {
  assert.equal(jobConfig('tcp', {}, team).proxy, undefined);
});

test('the origin card says where each setting comes from and hides credentials', () => {
  const h = String(settingsOrigin({ pw_locale: 'fr-FR', pw_proxy_auth: 'u:p' }, team));
  assert.match(h, /this check/);
  assert.match(h, /team defaults/);
  assert.match(h, /overrides the team/);
  assert.doesNotMatch(h, /u:p/);
  assert.equal(settingsOrigin({}, null), '');
});
