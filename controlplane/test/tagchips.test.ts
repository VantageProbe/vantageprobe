import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { tagChip, tagHue } from '../src/views';

describe('the colour of a tag', () => {
  it('is the same every time and does not care about case', () => {
    assert.equal(tagHue('payments'), tagHue('payments'));
    assert.equal(tagHue('Payments'), tagHue('payments'));
  });

  it('is one of twelve hues, and the usual tags do not all share one', () => {
    const names = [
      'prod',
      'staging',
      'payments',
      'checkout',
      'eu',
      'us',
      'critical',
      'beta',
      'internal',
      'api',
    ];
    const hues = new Set(names.map(tagHue));
    for (const h of hues) assert.ok(h >= 0 && h < 360 && h % 30 === 0, String(h));
    assert.ok(hues.size >= 5, `ten ordinary tags fall on ${hues.size} hues`);
  });

  it('is drawn on the link, which filters the list, and a tag cannot break out of it', () => {
    const chip = String(tagChip('a"><script>x</script>'));
    assert.match(chip, /class="chip tag" style="--tag-h:\d+"/);
    assert.ok(!chip.includes('<script>'));
    assert.match(String(tagChip('eu west')), /href="\/checks\?tag=eu%20west"/);
  });
});
