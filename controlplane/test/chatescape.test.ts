import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { escapeSlack, escapeTeams, requestFor } from '../src/notify';
import { render } from '../src/templating';

describe('text from a monitored site cannot become chat markup', () => {
  it('Slack: & < > are escaped, so <!channel> and disguised links stay text', () => {
    assert.equal(
      escapeSlack('<!channel> <https://evil|Fix it> a&b'),
      '&lt;!channel&gt; &lt;https://evil|Fix it&gt; a&amp;b',
    );
    const out = render('Failed: {{error}}', { error: '<!here>' }, { mode: 'slack' });
    assert.equal(out, 'Failed: &lt;!here&gt;');
    assert.equal(
      render('<{{url}}|open>', { url: 'https://x.test/a?b=1&c=2' }, { mode: 'slack' }),
      '<https://x.test/a?b=1&amp;c=2|open>',
    );
  });
  it('Teams: links, emphasis and tags are escaped', () => {
    const t = escapeTeams('[click](https://evil) <b>x</b> *y*');
    assert.ok(!t.includes('](') && !t.includes('<b>'));
  });
  it('the request carries the message it is given', () => {
    const r = requestFor(
      { kind: 'slack' } as never,
      { message: 'hi', rule: 'r', state: 'firing' } as never,
      'https://hooks.example/x',
    );
    assert.equal(JSON.parse(r.body).text, 'hi');
  });
});

describe('secret scrubbing', () => {
  it('also hides Base64 forms of a secret', async () => {
    const { scrubValues } = await import('../src/secrets');
    const v = 'hunter2-secret';
    const out = scrubValues(
      { h: `Basic ${Buffer.from(v).toString('base64')}`, u: Buffer.from(v).toString('base64url') },
      [v],
    );
    assert.ok(!JSON.stringify(out).includes(Buffer.from(v).toString('base64')));
    assert.ok(!JSON.stringify(out).includes(Buffer.from(v).toString('base64url')));
  });
});
