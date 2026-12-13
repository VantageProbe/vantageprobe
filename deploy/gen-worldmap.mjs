// Draws controlplane/public/worldmap.svg: the land of the world on an equirectangular grid, from Natural Earth's 1:110m land data (public domain),
// cropped to 84°N to 58°S. The map page places each vantage point with the same projection (see LAT_TOP, LAT_BOTTOM in src/mappage.ts).
//
//   npm i --no-save world-atlas@2 topojson-client@3 && node deploy/gen-worldmap.mjs
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
const { feature } = require('topojson-client');
const topo = JSON.parse(fs.readFileSync(require.resolve('world-atlas/land-110m.json'), 'utf8'));
const land = feature(topo, topo.objects.land);
const W = 1000, TOP = 84, BOTTOM = -58, H = Math.round((W * (TOP - BOTTOM)) / 360);
const px = (lon) => ((lon + 180) / 360) * W, py = (lat) => ((TOP - Math.max(BOTTOM, Math.min(TOP, lat))) / (TOP - BOTTOM)) * H;
const rings = [];
for (const f of land.features ?? [land]) for (const poly of f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates) for (const ring of poly) rings.push(ring);
// a shape that crosses the antimeridian jumps from +180 to -180 in the data; making its longitudes continuous keeps it one shape, and it is drawn again
// shifted by a whole turn so the part that runs off one edge appears on the other (the picture is clipped to the map)
const unwrap = (ring) => { const out = []; let off = 0, prev = null; for (const [lon, lat] of ring) { if (prev !== null && lon + off - prev > 180) off -= 360; else if (prev !== null && lon + off - prev < -180) off += 360; prev = lon + off; out.push([prev, lat]); } return out; };
const area = (r) => Math.abs(r.reduce((a, p, i) => { const q = r[(i + 1) % r.length]; return a + (p[0] * q[1] - q[0] * p[1]); }, 0) / 2);
// clip a ring to a latitude band (Sutherland-Hodgman, one edge at a time) so the crop cuts shapes instead of smearing them along the edge
const clip = (ring, keep, edge) => {
  const out = [];
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i], b = ring[(i + 1) % ring.length];
    const ina = keep(a[1]), inb = keep(b[1]);
    if (ina) out.push(a);
    if (ina !== inb) { const t = (edge - a[1]) / (b[1] - a[1]); out.push([a[0] + t * (b[0] - a[0]), edge]); }
  }
  return out;
};
let d = ''; let kept = 0;
for (const raw of rings) {
  const ring0 = unwrap(raw.slice(0, -1));   // GeoJSON rings repeat their first point
  if (area(ring0) < 0.6) continue;   // islands too small to see at this size
  const ring = clip(clip(ring0, (lat) => lat <= TOP, TOP), (lat) => lat >= BOTTOM, BOTTOM);
  if (ring.length < 3) continue;
  const lons = ring.map((p) => p[0]); const lo = Math.min(...lons), hi = Math.max(...lons);
  for (const shift of [0, -360, 360]) {
    if (hi + shift < -180 || lo + shift > 180) continue;   // this copy is entirely off the map
    const pts = []; let last = null;
    for (const [lon, lat] of ring) {
      const x = Math.round(px(lon + shift) * 10) / 10, y = Math.round(py(lat) * 10) / 10;
      if (last && last[0] === x && last[1] === y) continue;
      pts.push([x, y]); last = [x, y];
    }
    if (pts.length < 3) continue;
    d += 'M' + pts.map((p) => p.join(' ')).join('L') + 'Z'; kept++;
  }
}
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="World map"><path fill="currentColor" fill-rule="evenodd" d="${d}"/></svg>\n`;
fs.writeFileSync(new URL('../controlplane/public/worldmap.svg', import.meta.url), svg);
console.log(`${kept} shapes, ${svg.length} bytes, viewBox 0 0 ${W} ${H}`);
