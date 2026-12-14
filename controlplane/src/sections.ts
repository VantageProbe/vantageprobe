/**
 * Pages that belong together share one sidebar entry and a tab bar. The sidebar names the
 * section, the tabs name the pages in it. This table is the only place that says which pages
 * belong where: the sidebar, the tab bar and the highlight all read it.
 */
export type Section = {
  id: string;
  /** Sidebar label, and the label of the tab bar for assistive technology. */
  label: string;
  /** A tab may name the page's own title when that differs from the tab's label, so the page needs no trail. */
  tabs: readonly (readonly [href: string, label: string, title?: string])[];
};

export const SECTIONS: readonly Section[] = [
  {
    id: 'fleet',
    label: 'Agents',
    tabs: [
      ['/agents', 'Agents'],
      ['/map', 'Map'],
      ['/mesh', 'Mesh'],
      ['/networks', 'Networks'],
    ],
  },
  {
    id: 'alerting',
    label: 'Alerts',
    tabs: [
      ['/alerts', 'Alerts'],
      ['/insights', 'Incidents'],
      ['/maintenance', 'Maintenance'],
    ],
  },
  {
    id: 'dashboards',
    label: 'Dashboards',
    tabs: [
      ['/dashboards', 'Fleet', 'Fleet dashboard'],
      ['/boards', 'Boards'],
    ],
  },
  {
    id: 'service',
    label: 'Service levels',
    tabs: [
      ['/slos', 'SLOs'],
      ['/sla', 'SLA report'],
    ],
  },
  {
    id: 'sharing',
    label: 'Sharing',
    tabs: [
      ['/status-pages', 'Status pages'],
      ['/snapshots', 'Snapshots'],
    ],
  },
  {
    id: 'library',
    label: 'Library',
    tabs: [
      ['/tests', 'Tests'],
      ['/variables', 'Variables'],
      ['/secrets', 'Secrets'],
      ['/variables/connections', 'Connections'],
      ['/tests/defaults', 'Browser defaults'],
    ],
  },
];

const under = (path: string, href: string) => path === href || path.startsWith(`${href}/`);

/** The section a page belongs to, for a path such as `/boards/3` as well as `/boards`. */
export const sectionOf = (path: string): Section | undefined =>
  SECTIONS.find((s) => s.tabs.some(([h]) => under(path, h)));
