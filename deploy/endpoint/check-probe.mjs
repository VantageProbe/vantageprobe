// Reads `vantageprobe-agent probe` output on stdin and fails unless it looks like a real machine: used in CI on Linux, macOS and Windows.
import fs from 'node:fs';
const raw = fs.readFileSync(0, 'utf8');
const s = JSON.parse(raw.slice(raw.indexOf('{')));
const problems = [];
const need = (ok, msg) => { if (!ok) problems.push(msg); };
const pct = (v) => typeof v === 'number' && v >= 0 && v <= 100;
need(['ethernet', 'wifi', 'cellular', 'other'].includes(s.net?.type), `net.type is ${JSON.stringify(s.net?.type)}`);
need(typeof s.net?.iface === 'string' && s.net.iface.length > 0, 'no network interface was identified');
need(typeof s.gateway?.ip === 'string' && /^\d+\.\d+\.\d+\.\d+$/.test(s.gateway.ip), `no default gateway found (${JSON.stringify(s.gateway)})`);
need(pct(s.mem_pct) && s.mem_pct > 0, `mem_pct is ${s.mem_pct}`);
need(pct(s.cpu_pct), `cpu_pct is ${s.cpu_pct}`);
need(typeof s.uptime_s === 'number' && s.uptime_s > 0, `uptime_s is ${s.uptime_s}`);
need(typeof s.dns_ms === 'number' && s.dns_ms >= 0, `DNS did not resolve: ${s.dns_error ?? 'no timing'}`);
need(typeof s.vpn === 'boolean', 'vpn flag missing');
if (problems.length) { console.error('probe check FAILED:\n - ' + problems.join('\n - ')); process.exit(1); }
console.log('probe check passed');
