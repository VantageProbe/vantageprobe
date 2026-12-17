import fs from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';

/**
 * The Playwright report is one HTML file that carries both the viewer (a few hundred KB of script) and the test data. The file comes from
 * an agent, so serving it from this server's own address would let anything in it act as the signed-in person. Instead the viewer is the copy
 * this server ships (the version in tests/package-lock.json, put in the image at build time) and only the data is taken from the agent's
 * file, after it is checked to be plain base64. The trace viewer is served the same way. When the shipped viewer is missing, or the agent's
 * report was made by a different version, the agent's own file is served inside a sandbox instead (see app.ts).
 */
export interface Viewer {
  root: string; // folder holding htmlReport/ and traceViewer/
  shell: string; // the report page with its script and style inlined, minus the data
  script: string; // the viewer script, to recognise a report made by the same version
}

const MARK = '<template id="playwrightReportBase64">';
const DATA = /^data:application\/zip;base64,[A-Za-z0-9+/=]*$/;
/** A report bigger than this is not read into memory here; it is served sandboxed instead. */
export const MAX_REPORT_BYTES = 100 * 1024 * 1024;

let cached: Viewer | null | undefined;

/** Where the shipped viewer is: VIEWER_DIR, the image's /app/viewer, or a checkout's tests/node_modules. */
export function findViewerRoot(env = process.env.VIEWER_DIR): string | null {
  const here = path.resolve(__dirname, '..', '..');
  const candidates = [
    env,
    path.join(here, 'viewer'),
    path.resolve(here, '..', 'tests', 'node_modules', 'playwright-core', 'lib', 'vite'),
  ].filter((x): x is string => !!x);
  return candidates.find((c) => fs.existsSync(path.join(c, 'htmlReport', 'report.js'))) ?? null;
}

/** The shipped report viewer, or null when this install has none. Read once. */
export function loadViewer(root = findViewerRoot()): Viewer | null {
  if (cached !== undefined && root === undefined) return cached;
  if (!root) return null;
  try {
    const dir = path.join(root, 'htmlReport');
    const [html, js, css] = ['index.html', 'report.js', 'report.css'].map((f) =>
      fs.readFileSync(path.join(dir, f), 'utf8'),
    );
    const shell = html
      .replace(
        /<script type="module"[^>]*><\/script>/,
        () => `<script type="module">${js}</script>`,
      )
      .replace(/<link rel="stylesheet"[^>]*>/, () => `<style type='text/css'>${css}</style>`);
    return { root, shell, script: js };
  } catch {
    return null;
  }
}
export function viewer(): Viewer | null {
  if (cached === undefined) cached = loadViewer();
  return cached;
}
export function resetViewerForTests(): void {
  cached = undefined;
}

/** The report data inside an agent's report file (the `data:application/zip;base64,…` text), or null when it is not what it should be. */
export function reportData(file: string): string | null {
  const at = file.lastIndexOf(MARK);
  if (at < 0) return null;
  const end = file.indexOf('</template>', at);
  if (end < 0) return null;
  const data = file.slice(at + MARK.length, end);
  return DATA.test(data) ? data : null;
}

/** The report page from the shipped viewer and the agent's data, or null when the agent's file was made by another version of the viewer. */
export function composeReport(v: Viewer, agentFile: string): string | null {
  if (!agentFile.includes(v.script)) return null;
  const data = reportData(agentFile);
  if (!data) return null;
  return `${v.shell}${MARK}${data}</template>`;
}

/** A file of the shipped trace viewer, or null for anything outside it. */
export function traceViewerFile(v: Viewer, rel: string): string | null {
  const base = path.join(v.root, 'traceViewer');
  const clean = rel === '' ? 'index.html' : rel;
  if (
    !/^[A-Za-z0-9._@-]+(\/[A-Za-z0-9._@-]+)*$/.test(clean) ||
    clean.split('/').some((p) => p.startsWith('.'))
  )
    return null;
  const f = path.join(base, clean);
  if (!f.startsWith(base + path.sep)) return null;
  try {
    return fs.statSync(f).isFile() ? f : null;
  } catch {
    return null;
  }
}

/** A stream read to the end as text, or null when it is longer than the limit. */
export async function readCapped(body: unknown, limit = MAX_REPORT_BYTES): Promise<string | null> {
  const parts: Buffer[] = [];
  let n = 0;
  for await (const c of body as Readable) {
    const b = Buffer.isBuffer(c) ? c : Buffer.from(c);
    n += b.length;
    if (n > limit) {
      (body as Readable).destroy();
      return null;
    }
    parts.push(b);
  }
  return Buffer.concat(parts).toString('utf8');
}
