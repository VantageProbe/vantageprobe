import { html } from './views';

// Where each file of a release lives. The names are the ones release.yml publishes; the base is
// RELEASE_BASE, so a mirror for an air-gapped site works the same way.
const AGENTS = [
  ['Windows', '64-bit', 'vantageprobe-agent_windows_amd64.zip'],
  ['Windows', 'ARM', 'vantageprobe-agent_windows_arm64.zip'],
  ['macOS', 'installer (Apple silicon and Intel)', 'vantageprobe-agent_macos_universal.pkg'],
  ['Linux', 'x86-64', 'vantageprobe-agent_linux_amd64.tar.gz'],
  ['Linux', 'ARM64', 'vantageprobe-agent_linux_arm64.tar.gz'],
] as const;

export const EXTENSIONS = {
  recorder: ['VantageProbe Recorder', 'vantageprobe-recorder.zip'],
  appExperience: ['VantageProbe app experience', 'vantageprobe-app-experience.zip'],
} as const;

const url = (base: string, file: string) => `${base.replace(/\/+$/, '')}/${file}`;

/** One download button per platform: the command stays on the page, this is the other way in. */
export function agentDownloads(base: string) {
  return html`<div class="dl">${AGENTS.map(
    ([os, what, file]) =>
      html`<a class="btn" href="${url(base, file)}" download><b>${os}</b> <span class="mut">${what}</span></a>`,
  )}</div>`;
}

/** A download button for one of the browser extensions, with the steps to load it. */
export function extensionDownload(base: string, which: keyof typeof EXTENSIONS) {
  const [name, file] = EXTENSIONS[which];
  return html`<div class="dl"><a class="btn" href="${url(base, file)}" download>Download ${name} (.zip)</a></div>
  <p class="mut">Unzip it, open <span class="mono">chrome://extensions</span> (or <span class="mono">edge://extensions</span>), turn on <b>Developer mode</b>, choose <b>Load unpacked</b> and pick the folder.</p>`;
}
