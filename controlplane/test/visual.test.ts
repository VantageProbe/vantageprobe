import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { decodePng, encodePng, PngError, type Raster } from '../src/png';
import { compareImages, comparePng } from '../src/visual';

// Pictures written by another encoder (Pillow): every colour type the decoder reads, 8 and 16 bits. The expected pixels were read back with Pillow too.
const W = 48,
  H = 40;
const FIXTURES: Record<string, string> = {
  rgb: 'iVBORw0KGgoAAAANSUhEUgAAADAAAAAoCAIAAAA35e4mAAAFcElEQVR4nGVYW5LkIAwTYENy//MG9sORRumtmppKp3nYQpJNN6AlZmIkkIhEJjr/n8RKnMSdAN8jMRIr0Ti+JXpiJDIRic0BJ3Hx20zsxJWIxJMIfnUSmViJJ3EnRmAG0IEBBNCAAAIA0IHkSwANGMABBjCAxr8ONGACHQjgcFZwVq3Z+X8DCUzgAW6Or702kIG5uE2Ftfnws/fg/8ntK1Bwdc3tXAFAAo8tVR+DzxVNZXWADiAwn+/2Bzjcu/N5ApsJdY5ZALjxzXUFaoX1AIu7VgKXbTQs+lbDAnMAN5f2RQePoBOYQ9gnjyMIA/jt5rnUgAU0fjX4rMGLiYkAKzB1nIMJBTMA91ZwYtLic53U4Jvg8yaTaoCQrunTjqn2fWkUmB1YXLoyDstgMGORKZl9J1UHly7wmlEbwMOXnVEuo0SQjvXcitTDyNhss2HLHTKgDgXA4vjN7Q+wgUnJgHxqxGyRc4dpNEu+Ab04NCgTEMlpitjAxWOq54eYdwIGqqbb+8HQk8RXhg+DlnHUe1RAmiaolEQYqs2cpjH6Crr2uEwvnmE36U3zrUnWdo6c8Yb19yp5wHovKXVTe7M9gnuITw8/llm48cqfthHjTyiBqWyEAUiRQ7UvQnIT7WUHvYgT7JjCxsOILJhF6m18alU6ZFmPafhQpV5MDhGWjD36MDsV2LepJMhiZajIanAGpmDvdORhgsJXess4e0g7mUUaSbXfsTHnP18Npl2OMMqHxA9QX8LzGLCXEevhaR6jiDx62ftFOxjGszCeDNLgPTLYCM/pGAadugCHpbliWVG5URpgjUFLAcHB+FaMi1hEkVo6muS8W7A8ZnxFMW2PRvXFF93g+GGpymk7Z4Fb9wpICf2xnZM3RaRF5QvuLo0Sa5yyrSaARJaAusWaJtg/2UuxR70SR6sAHfJRJxXm7IOJKjK9VDugrmMZ9pr4OvWhqbjXqSzLpjfhTavww9JwN4eFIkguNT00aFVcLfUUQsf2hokw2Bh06/EUhPikWrHMNeq5GpttItiGq8oi6DhXqUxclm+qZF5flnhpG2ayqoA3c2t0JqGlaKaZgiyqltpVXMN0cVHD3brEwYCmEVxl7mJwFZMoD37sxi3R1Hvl2vftqZVHmmdImboYwLSQBthgFzHsyLwvAKGS6BZZpTotIfdq0MREFZ20/AbX+rnfXN+Wb37tQDloogJSa6XqIUm+Tn3MpsJaGTCzQSRgPeGwfihJz2G9G4x8Kh3PF8JG4r9SLZV5hVdxCdJQdpCWfTPyJqNsVoLUnywT1La5ycguk+0RqafhLzUJzId1qhEwmJ2oo1Xdzm9//djGsO2UxlZRC8zNFAex1b3uyB6+9zodZdq5aJZueWH1C9z1MoakwVzr9FLZoF5AAqZVH80Hp0nkuqhL58OeYcBrC78iNmN6ceb9sWFa9dbNchmqx8TlRUpe1b74w5SlBnfYTUZ4r2/v+3JI53V40j9+GHajFYHS6j9M5+rXxAS97FYV1GLrVnmqH+qsfIeFYltxdVMWeLq8qgIoAXEOxpJmATWzlWZn+ramZYzeO3fjRLO1Nuvz5GDV42OOADtEWG8PI9bF1Tr12+kXKVI/xG0ThmZQq+UIk6FI8NM9qohKg/ObgIpMWu9bIR711LDlYJB6qZ92Cn6OaZCo85RCg9mK6WE0SmuGWh2ZhKPbyWVqCkvOfW98ux/vC5R3swUf+lO3U46vrbzXIBlaM60NC0X+pGm6Nl2Gk/eW3X7oWDbyGOqdKhksA28/JACllx/2NDsUl1hjP6l8ksyd1hfIJwWtjtWNoPypF4ca+d+Mp431yNft9isbvuJaZsrbKk+3h/ZdTb2iTv/8AwsUgLhmbpHVAAAAAElFTkSuQmCC',
  rgba: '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',
  gray: 'iVBORw0KGgoAAAANSUhEUgAAADAAAAAoCAAAAACd7CatAAABcklEQVR4nHVVW5ZDMQgqSPe/y65jPhIfJJmfnhljFJB48SFJgiQRqN8VWf8gCJJggIQ4bmTejOzfrCZZHGRgl0SsUOzclSKtTsxDNpRs170QUGQOr5RBpuP6FiU/4KwzThVBVLFLoEzvA30Lu6k3uxghCd01zqQbIhQ0EsbRYltp6dAhcORlg4UakhsibhoFFAFSMk4mrk9sqyJN4W7CRokga9LpIK9v4AJkkQ48xHp4hMut/0zsBUs6MD/+7tZgkq5oW72lN4w1uDEd5vs5jEowUB1a0HXhmCTz6SkOmLPaY/KQukxcLK4lsGW9bWTvxmicFyYbu5CcpHo4ZuwGTVqXvWbM+lObvZX6mj0g86xDr4Mta6ZM0DzrlFtfDnXLXW4d1mFMiAPcXrjridoC4zM/Q5JtZ+doPhqynoJ65Sn0kvXBbk6yt2itGc9/Stbd0t4PSw/oA8X8ZF197NFtLvaNO1bg/sjNyA9J2qcwi/oe4R9d4w+RN4C5LAAAAABJRU5ErkJggg==',
  la: 'iVBORw0KGgoAAAANSUhEUgAAADAAAAAoCAQAAAASjrH6AAABs0lEQVR4nJVXWxIDIQjzQe9/y16j/XCrPBKk05mOq4iQBNbt7TPa79fVaO4nPdY2eqW3qdZ6G3tFRG0YwVE3q9jGjn1o6oBovv7XBh3jGusn61Z7ETEJjbDRxo7csKyWtczgZhScYFaQvbwAQdmGyEvOiczt3sd11453jnbIq0XMuehYJpydh+SYKN7A82IHy4QR3xDO7KyYnzrgUc2QIToMFdojU0nbggWKMRHhPDtFgCOedg4dkskmmUeTkcsZ2oXmK9n3nSx6DtuZdSTP1ouaYuB4K9Ou/ymtKlQ7A4ZxbR7lvFXkycRYsgO4zXoKhYZLZoTXTd5DD8whA5tNPCAvRT27VmRekGSRIfeRr35UxBpGhnEOrFERUwirbR8vZ+JyAOOFH+A52iQjUCIPCOURrPTYXFtYw+KKsXcidBh94fDOmiEedxiZeicMZTyHlQdIrj9V5uHdlDUJlkfkxRWav75Wyom591b7pV+51rJaz1hzzS7Gchcwk7KSaY02VorowhmuLZn7ur5QZq5d19oyRhwjQT6h7tnw95rlhH6j5Xc9+5XGbN6nDljsXGEMKp/jF+CVEJN8pAmnAAAAAElFTkSuQmCC',
  pal: 'iVBORw0KGgoAAAANSUhEUgAAADAAAAAoBAMAAABKqWRCAAAAMFBMVEXNzN2PzL7NjcSPjZ8325E3uoFTjXsZjVjNUaePUYHNGIqPGGVTUV0ZUTtTGEEZGB6FloN8AAAA0UlEQVR4nM3SQW6DMBCF4Q/q7JObROpFcpvehRUXqsQFgrgBXhMFujAQECSpuqoX1sz8nvG8sbMBtOB7YeeerF+B++uMYQmG16WqZ+AM4gI0DfQV9AnUgTpZHOPDll3xZ+U7Apc6VgLflHoD4hZU4JicAMXhguLjTFceLnSloCu5KXBX4EaB7Av/WnmFWXmAvnHazWim5h8ZdTA+entKqdM+fwZtn8Kjn+unGmN8vmPlmgWGsdAQ1xNJ7S56WoExXK3BELenId/E49TV/vp8Ot0fgF9Pe9q/S/kAAAAASUVORK5CYII=',
  gray16:
    'iVBORw0KGgoAAAANSUhEUgAAADAAAAAoEAAAAADNfPruAAAApElEQVR4nO2WzQ6AIAyDYYneSXz/Z/UOK7KtuyDpjZ9+OmallnI9um4wbpuR0nRVMG6dgQAWGACwjRWsAuzlwTsUgKf6eMcAYB0ueAOufe0BfPvFNo2AZWVxBCyWxR6wxIswHxe2fS/J6Z2hRFn2pYk9XU5cO55yJlJc45PcLK6xSHGd8U2cuP5UQlwP/4Nd45oFNl/fT1w77Q3Xd3bT/iSuI+AXPlKBtDJQyHAAAAAASUVORK5CYII=',
};
const MORE: Record<string, string> = {
  one: 'iVBORw0KGgoAAAANSUhEUgAAADAAAAAoAQAAAACQ/ETcAAABI0lEQVR4nAEYAef+AdAAAS/DogLf4gwHFwgAxieMTNf5AGdfz/9x1wKpI88w5uUAxV7770paAG8e4x+15wFEKKA1CDMAqZxC8kTfBM8INf4xbAIhQABRN/oBGcgvLiUOASoJccY0ZQGV72rlPWkC118n9Z8gAY74CEDAlQTgNAdf1bABGlgE9zCMAk8Sa+sqbABa4lHSKykB+SsASg4bAGkL5sxKWAKx8gDLzBkB593SQbkiALYG8SX3igEOqsX9tbYAxBaHNKD5ASRl0MG5xQKQxPbC9p4C0o9fjhFHAbEH6FPJKwQLKRWX0tACsCspDNEXAuOgTO+eBAHI3TOjOSYElYdN2/j0AOW7Rq0MzgFjOiBln/YBOpbC2QMJAgVBGACDJtEYc3F8QkENAAAAAElFTkSuQmCC',
  pal2: 'iVBORw0KGgoAAAANSUhEUgAAADAAAAAoAgMAAADF6ZHiAAAADFBMVEUKFB7IZDIA/wD/AP/JKn5jAAAAHElEQVR4nGOUZkAAlkBkjisyRxSJwziqZ9jpAQCUpAg/fyV6QQAAAABJRU5ErkJggg==',
};
Object.assign(FIXTURES, MORE);
const AT: [number, number][] = [
  [0, 0],
  [7, 3],
  [W - 1, H - 1],
  [20, 31],
];
const EXPECTED: Record<string, number[][]> = {
  rgb: [
    [0, 0, 1, 255],
    [35, 18, 33, 255],
    [235, 234, 2, 255],
    [100, 186, 159, 255],
  ],
  rgba: [
    [0, 0, 1, 0],
    [35, 18, 33, 35],
    [235, 234, 2, 235],
    [100, 186, 159, 100],
  ],
  gray: [
    [0, 0, 0, 255],
    [25, 25, 25, 255],
    [208, 208, 208, 255],
    [157, 157, 157, 255],
  ],
  la: [
    [0, 0, 0, 255],
    [25, 25, 25, 255],
    [208, 208, 208, 255],
    [157, 157, 157, 255],
  ],
  pal: [
    [25, 24, 30, 255],
    [25, 24, 30, 255],
    [143, 141, 159, 255],
    [55, 186, 129, 255],
  ],
  gray16: [
    [0, 0, 0, 255],
    [35, 35, 35, 255],
    [241, 241, 241, 255],
    [103, 103, 103, 255],
  ],
  one: [
    [255, 255, 255, 255],
    [255, 255, 255, 255],
    [255, 255, 255, 255],
    [255, 255, 255, 255],
  ],
  pal2: [
    [10, 20, 30, 255],
    [0, 255, 0, 255],
    [0, 255, 0, 255],
    [255, 0, 255, 255],
  ],
};

const pix = (r: Raster, x: number, y: number) =>
  Array.from(r.data.subarray((y * r.width + x) * 4, (y * r.width + x) * 4 + 4));
const solid = (w: number, h: number, rgba: [number, number, number, number]): Raster => {
  const data = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) data.set(rgba, i * 4);
  return { width: w, height: h, data };
};
const paint = (
  r: Raster,
  x0: number,
  y0: number,
  w: number,
  h: number,
  rgba: [number, number, number, number],
) => {
  for (let y = y0; y < y0 + h; y++)
    for (let x = x0; x < x0 + w; x++) r.data.set(rgba, (y * r.width + x) * 4);
  return r;
};

describe('PNG decoding', () => {
  for (const name of Object.keys(FIXTURES)) {
    it(`reads a ${name} picture written by another encoder`, () => {
      const r = decodePng(Buffer.from(FIXTURES[name], 'base64'));
      assert.deepEqual([r.width, r.height], [W, H]);
      for (const [i, [x, y]] of AT.entries()) {
        assert.deepEqual(pix(r, x, y), EXPECTED[name][i], `${name} at ${x},${y}`);
      }
    });
  }

  it('undoes every row filter', () => {
    // a picture filtered row by row with each of the five filters, written here, must come back unchanged
    const w = 9,
      h = 10,
      bpp = 4,
      stride = w * bpp;
    const src = Buffer.alloc(stride * h);
    for (let i = 0; i < src.length; i++) src[i] = (i * 37 + (i >> 3) * 11) & 255;
    const rows: Buffer[] = [];
    for (let y = 0; y < h; y++) {
      const f = y % 5;
      const row = Buffer.alloc(stride + 1);
      row[0] = f;
      for (let i = 0; i < stride; i++) {
        const x = src[y * stride + i],
          a = i >= bpp ? src[y * stride + i - bpp] : 0,
          b = y ? src[(y - 1) * stride + i] : 0,
          c = i >= bpp && y ? src[(y - 1) * stride + i - bpp] : 0;
        const pred =
          f === 0
            ? 0
            : f === 1
              ? a
              : f === 2
                ? b
                : f === 3
                  ? (a + b) >> 1
                  : (() => {
                      const pa = Math.abs(b - c),
                        pb = Math.abs(a - c),
                        pc = Math.abs(a + b - 2 * c);
                      return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
                    })();
        row[i + 1] = (x - pred) & 255;
      }
      rows.push(row);
    }
    const png = encodePng({ width: 1, height: 1, data: new Uint8Array(4) }); // borrow a valid frame, then swap the image data in
    const idat = zlib.deflateSync(Buffer.concat(rows));
    const head = Buffer.from(png.subarray(0, 8 + 25));
    head.writeUInt32BE(w, 16);
    head.writeUInt32BE(h, 20);
    const out = decodePng(
      Buffer.concat([
        head,
        (() => {
          const c = Buffer.alloc(12 + idat.length);
          c.writeUInt32BE(idat.length, 0);
          c.write('IDAT', 4, 'latin1');
          idat.copy(c, 8);
          return c;
        })(),
        Buffer.from(png.subarray(png.length - 12)),
      ]),
    );
    assert.deepEqual(Buffer.from(out.data), src);
  });

  it('round-trips what it writes', () => {
    const r = solid(13, 7, [10, 20, 30, 255]);
    paint(r, 2, 2, 3, 3, [200, 0, 90, 128]);
    const back = decodePng(encodePng(r));
    assert.deepEqual(Buffer.from(back.data), Buffer.from(r.data));
    assert.deepEqual([back.width, back.height], [13, 7]);
  });

  it('refuses what is not a usable picture, with a reason, and never throws anything else', () => {
    const good = encodePng(solid(4, 4, [1, 2, 3, 255]));
    const cases: [string, Buffer, RegExp][] = [
      [
        'text',
        Buffer.from('not an image at all, but long enough to look at it properly'),
        /not a PNG/,
      ],
      ['empty', Buffer.alloc(0), /not a PNG/],
      ['cut short', good.subarray(0, good.length - 20), /cut short|damaged/],
      [
        'damaged data',
        Buffer.concat([good.subarray(0, 41), Buffer.from('zzzzzzzz'), good.subarray(49)]),
        /damaged|cut short/,
      ],
      [
        'interlaced',
        (() => {
          const b = Buffer.from(good);
          b[28] = 1;
          return b;
        })(),
        /interlaced/,
      ],
      [
        '3 bits',
        (() => {
          const b = Buffer.from(good);
          b[24] = 3;
          return b;
        })(),
        /3-bit/,
      ],
      [
        '1 bit colour',
        (() => {
          const b = Buffer.from(good);
          b[24] = 1;
          return b;
        })(),
        /1-bit/,
      ], // the picture is RGBA, which cannot be 1 bit
    ];
    for (const [name, buf, re] of cases)
      assert.throws(
        () => decodePng(buf),
        (e: Error) => e instanceof PngError && re.test(e.message),
        name,
      );
    assert.throws(() => decodePng(encodePng(solid(40, 40, [0, 0, 0, 255])), 1000), /too large/);
    for (let n = 0; n < 60; n++) {
      const junk = Buffer.from(good);
      junk[(n * 7) % junk.length] ^= 0xff;
      try {
        decodePng(junk);
      } catch (e) {
        assert.ok(
          e instanceof PngError,
          `corrupted byte ${(n * 7) % junk.length}: ${(e as Error).message}`,
        );
      }
    }
  });
});

describe('comparing screenshots', () => {
  it('matches identical pictures and ignores noise below the threshold', () => {
    const a = solid(100, 50, [250, 250, 250, 255]);
    const b = solid(100, 50, [250, 250, 250, 255]);
    paint(b, 10, 10, 5, 5, [240, 250, 250, 255]); // a shift of 10 of 255 is not a change
    const c = compareImages(a, b);
    assert.deepEqual([c.status, c.changedPx, c.diffPct, c.diff], ['match', 0, 0, undefined]);
  });

  it('counts the pixels that changed and draws them', () => {
    const a = solid(100, 50, [255, 255, 255, 255]);
    const b = paint(solid(100, 50, [255, 255, 255, 255]), 20, 20, 10, 10, [0, 0, 0, 255]);
    const c = compareImages(a, b, 0.1);
    assert.deepEqual([c.status, c.changedPx, c.diffPct], ['diff', 100, 2]);
    const d = decodePng(c.diff!);
    assert.deepEqual(pix(d, 25, 25), [255, 0, 60, 255], 'a changed pixel is red');
    assert.deepEqual(
      pix(d, 2, 2)
        .slice(0, 3)
        .every((v) => v > 220),
      true,
      'the rest is the faded baseline',
    );
  });

  it('allows what the tolerance allows, and no more', () => {
    const a = solid(100, 100, [255, 255, 255, 255]);
    const b = paint(solid(100, 100, [255, 255, 255, 255]), 0, 0, 5, 4, [0, 0, 0, 255]); // 20 of 10,000 = 0.2%
    assert.equal(compareImages(a, b, 0.1).status, 'diff');
    const ok = compareImages(a, b, 0.5);
    assert.deepEqual([ok.status, ok.diffPct], ['match', 0.2]);
    assert.ok(ok.diff, 'still drawn so it can be looked at');
    assert.equal(compareImages(a, b, 0).status, 'diff');
  });

  it('calls a different size a change without comparing pixels', () => {
    const c = compareImages(solid(100, 50, [1, 1, 1, 255]), solid(100, 80, [1, 1, 1, 255]));
    assert.deepEqual(
      [c.status, c.diffPct, c.baseHeight, c.height, c.diff],
      ['size', 100, 50, 80, undefined],
    );
  });

  it('works on PNG files and says which one it could not read', () => {
    const a = encodePng(solid(20, 20, [255, 255, 255, 255]));
    const b = encodePng(paint(solid(20, 20, [255, 255, 255, 255]), 0, 0, 10, 10, [0, 0, 0, 255]));
    const r = comparePng(a, b, 0.1);
    assert.ok(!('error' in r));
    assert.equal((r as { status: string }).status, 'diff');
    assert.equal((r as { diffPct: number }).diffPct, 25);
    assert.deepEqual(comparePng(Buffer.from('junk'), b), {
      error: 'not a PNG image',
      which: 'baseline',
    });
    assert.deepEqual(comparePng(a, Buffer.from('junk')), {
      error: 'not a PNG image',
      which: 'current',
    });
  });
});
