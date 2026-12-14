// Retakes the screenshots in docs/img from a control plane that holds the demo data.
//
//   docker compose exec controlplane node dist/src/demo.js        (sample checks, agents, alerts, and the demo's browser test)
//   BASE=http://localhost:8080 ADMIN_PASSWORD=... OUT=docs/img/ node deploy/docs-screenshots.mjs
//
// Run it against a throwaway instance started with ADMIN_PASSWORD set (so no "change your password" banner shows), SELF_MONITOR=false (so
// its own checks, with no agent to run them, stay out of the pictures), SECRETS_KEY set (for the
// channel examples) and PUBLIC_URL set to an example address. It adds what the pictures need beyond the demo data: channels, roles, people, an
// edit for the audit log, three no-code tests (two deployed, then one changed and one added so changes are waiting) and a workflow.
// Demo agents only look online while something keeps their last_seen fresh: run `UPDATE agents SET last_seen = now()` every few seconds while
// this script runs, or the overview says no agents are online. The Storage numbers come from the retention pass, which runs at start-up and
// then hourly; put some evidence in ARTIFACT_DIR first if you want that picture to be fuller.
// recorder.png comes from the browser tests instead (a real recording session with the agent's own recorder): run
//   DOCS_IMG=$PWD/docs/img node --test --test-name-pattern="records a sign-in" controlplane/dist/test/e2e/recording.test.js
// Needs Playwright (npm i playwright). Pictures are 2000 px wide; shrink them afterwards if you like.
import { chromium } from 'playwright';
const base = process.env.BASE || 'http://127.0.0.1:8080';
const out = process.env.OUT || 'docs/img/';
const USER = process.env.ADMIN_USER || 'admin',
  PASS = process.env.ADMIN_PASSWORD;
if (!PASS) {
  console.error('Set ADMIN_PASSWORD (and BASE, OUT).');
  process.exit(1);
}
const failed = [];
(async () => {
  const b = await chromium.launch();
  const ctx = await b.newContext({ viewport: { width: 1360, height: 860 }, deviceScaleFactor: 2000 / 1360 });
  const p = await ctx.newPage();
  await p.goto(base + '/login');
  await p.fill('input[name=username]', USER);
  await p.fill('input[name=password]', PASS);
  await Promise.all([p.waitForNavigation(), p.click('button.pri, button[type=submit]')]);
  const post = (url, data) =>
    p.evaluate(
      async ([u, d]) => {
        const r = await fetch(u, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams(Object.entries(d).flatMap(([k, v]) => (Array.isArray(v) ? v.map((x) => [k, x]) : [[k, v]]))),
          redirect: 'manual',
        });
        return r.status || r.type;
      },
      [url, data],
    );
  // one picture: a failure is reported and the rest still taken
  const take = async (name, fn) => {
    try {
      await fn();
      await p.screenshot({ path: out + name });
      console.log('ok', name);
    } catch (e) {
      failed.push(name);
      console.error('FAILED', name, String(e).split('\n')[0]);
    }
  };
  const open = async (path, wait = 1500) => {
    await p.goto(base + path);
    await p.waitForTimeout(wait);
  };
  const scrollTo = async (sel, up = 20) => {
    await p.locator(sel).first().evaluate((el) => el.scrollIntoView());
    await p.evaluate((u) => window.scrollBy(0, -u), up);
    await p.waitForTimeout(500);
  };

  // things for the audit log, roles and channels to show
  await post('/settings/secrets', { name: 'TWILIO_SID', value: 'AC00000000000000000000000000000000' });
  await post('/settings/secrets', { name: 'TWILIO_TOKEN', value: 'token-value' });
  await post('/alerts/channels', { name: 'noc-email', kind: 'email', recipients: 'noc@example.com, oncall@example.com' });
  await post('/alerts/channels', { name: 'oncall-sms', kind: 'sms', url: 'https://api.twilio.com/2010-04-01/Accounts/{{secret.TWILIO_SID}}/Messages.json', s_method: 'POST', s_content_type: 'application/x-www-form-urlencoded', s_body: 'To={{to}}&From=%2B15550100&Body={{message}}', s_message: '{{status}} {{check}}{{#if error}}: {{error|truncate:80}}{{/if}} {{link}}', s_to: '+15551234567', auth_type: 'basic', auth_user: '{{secret.TWILIO_SID}}', auth_secret: 'TWILIO_TOKEN' });
  await post('/alerts/channels', { name: 'ops-webhook', kind: 'webhook', url: 'https://hooks.example.com/vantageprobe', s_method: 'POST', s_content_type: 'application/json', s_body: '{\n  "text": "{{status}}: {{check_name}} from {{agent}}",\n  "error": "{{error}}",\n  "link": "{{link}}"\n}', hname: ['X-Env'], hvalue: ['production'], auth_type: 'none' });
  await post('/settings/roles', { name: 'On-call', description: 'Watches the services and handles alerts', perm: ['checks.view', 'checks.run', 'alerts.ack', 'maintenance.edit', 'snapshots.edit'] });
  await post('/settings/roles', { name: 'Check author', description: 'Builds checks and tests, not alerts or people', perm: ['checks.edit', 'tests.edit', 'variables.edit', 'slos.edit'] });
  await post('/settings/members/create', { username: 'olivia', password: 'a-long-password-1', email: 'olivia@example.com', role: 'on-call' });
  await post('/settings/members/create', { username: 'sam', password: 'a-long-password-2', email: 'sam@example.com', role: 'check-author' });
  await open('/checks', 600);
  const home = await p.locator('a[href^="/checks/"]', { hasText: 'Shop storefront' }).first().getAttribute('href');
  await post(home, { name: 'Shop storefront (demo)', type: 'http', target: 'https://shop.example.com/en/store', interval_seconds: '120', timeout_seconds: '30', enabled: 'on', all_agents: 'on', cfg_expect_status: '200', group_name: 'Storefront' });

  // no-code tests: two deployed, then one changed and one added, so the Library shows changes waiting
  const cart = [
    { action: 'goto', value: 'https://shop.example.com/' },
    { action: 'fill', name: 'Search', targets: ['role=searchbox[name="Search"]', 'css=#q'], value: 'trail shoes' },
    { action: 'click', name: 'First result', targets: ['role=link[name="Trail runner"]', 'css=.result a'] },
    { action: 'click', name: 'Add to cart', targets: ['role=button[name="Add to cart"]', 'css=#add'] },
    { action: 'assertText', name: 'Cart count', targets: ['css=.cart-count'], value: '1' },
  ];
  const login = [
    { action: 'goto', value: '{{var.baseUrl}}/login' },
    { action: 'fill', name: 'Email', targets: ['label=Email'], value: '{{var.user}}' },
    { action: 'fill', name: 'Password', targets: ['label=Password'], value: '{{secret.SHOP_PASSWORD}}' },
    { action: 'click', name: 'Sign in', targets: ['role=button[name="Sign in"]'] },
    { action: 'assertUrl', value: '/account' },
  ];
  await post('/tests/builder', { name: 'shop add to cart', steps: JSON.stringify(cart) });
  await post('/tests/builder', { name: 'shop sign in', steps: JSON.stringify(login) });
  await post('/tests/save', { path: 'README.md', content: '# Shop tests\n\nBrowser tests for the shop.\n', do: 'deploy', message: 'Shop tests' });
  await post('/tests/builder', { name: 'shop add to cart', steps: JSON.stringify([...cart.slice(0, 4), { action: 'click', name: 'Open cart', targets: ['role=link[name="Cart"]'] }, { action: 'assertText', name: 'Cart total', targets: ['css=.total'], value: '$89.00' }]) });
  await post('/tests/builder', { name: 'shop checkout', steps: JSON.stringify([{ action: 'include', value: 'shop-sign-in' }, ...cart.slice(0, 4), { action: 'click', name: 'Checkout', targets: ['role=button[name="Checkout"]'] }]) });

  // a workflow drawn from a starting point
  await post('/workflows', { name: 'Open a ticket for checkout failures', start: 'ticket' });

  await take('overview.png', () => open('/'));
  await take('checks.png', () => open('/checks'));
  await open('/checks', 600);
  const href = await p.locator('a[href^="/checks/"]', { hasText: 'Shop checkout' }).first().getAttribute('href');
  await take('check.png', () => open(href + '?tab=overview', 2500));
  await take('transaction.png', async () => {
    // the run under the chart: steps, pages, pictures and every request on one time axis
    await open(href, 3000);
    await p.waitForSelector('.txview .tx-lane, .txview [class*="lane"]', { timeout: 15000 }).catch(() => {});
    await scrollTo('.txview', 60);
  });
  // a device with a rough patch of Wi-Fi: the path with its experience score, and the route to one application
  await open('/endpoints', 800);
  const dev = await p.locator('a[href^="/endpoints/"]', { hasText: 'demo-laptop-fin-014' }).first().getAttribute('href');
  await take('endpoint-device.png', async () => {
    await open(dev, 2500);
    await scrollTo('h2:has-text("How this device is doing")');
  });
  await take('endpoint-route.png', async () => {
    await open(dev, 2500);
    await scrollTo('h2:has-text("The route to")');
  });
  // a traceroute over several flows: one hop answered by two routers, and the path MTU beside the facts
  await take('path-split.png', async () => {
    await open('/runs?check=path-shop&agent=singapore-hub', 800);
    const split = await p.locator('a[href^="/runs/job-"]').first().getAttribute('href');
    await open(split, 2200);
    await scrollTo('h2:has-text("Network path")');
  });
  // real users beside the check that watches the same pages
  await take('beyond.png', async () => {
    await open(href + '?tab=overview', 2500);
    await scrollTo('#beyond', 70);
  });
  // one question over every agent, and the board built from such questions
  await take('explore.png', () => open('/explore?measure=duration&stat=p95&by=site&range=7d', 2500));
  await take('networks.png', () => open('/networks?range=7d', 1500));
  await open('/boards', 600);
  const board = await p.locator('a[href^="/boards/"]', { hasText: 'Service overview (demo)' }).first().getAttribute('href');
  await take('board.png', () => open(board, 3000));
  await take('map.png', () => open('/map'));
  await take('mesh.png', () => open('/mesh'));
  await take('dashboard.png', () => open('/dashboards', 2500));
  await take('alerts.png', () => open('/alerts'));
  await take('channel-editor.png', () => open('/alerts/channels/new?kind=webhook', 2000));
  await take('roles.png', () => open('/settings/roles'));
  await take('role-editor.png', () => open('/settings/roles/new?from=operator'));
  await take('tests.png', async () => {
    await open('/tests?file=shop-add-to-cart.spec.ts', 1800);
    await scrollTo('h2:has-text("Waiting to deploy")', 40);
  });
  await take('test-editor.png', () => open('/tests/builder?name=shop-add-to-cart', 1800));
  await take('workflows.png', async () => {
    await p.setViewportSize({ width: 1360, height: 1250 }); // tall enough for the whole drawing
    await open('/workflows', 800);
    const wf = await p.locator('a[href^="/workflows/"]', { hasText: 'Open a ticket' }).first().getAttribute('href');
    await open(wf.replace(/\/edit$/, '') + '/edit', 2000);
    // a test run with sample data marks each step; it sends nothing
    await p.click('button:has-text("Test run")').catch(() => {});
    await p.waitForTimeout(2500);
    await p.evaluate(() => window.scrollTo(0, 0));
  });
  await p.setViewportSize({ width: 1360, height: 860 });
  await take('storage.png', async () => {
    await open('/settings?tab=storage', 1200);
    await scrollTo('#storage', 20);
  });
  await take('audit.png', () => open('/audit', 2000));
  await take('api-reference.png', () => open('/api-docs#post-alerts-channels', 1200));
  await b.close();
  if (failed.length) {
    console.error('Not taken:', failed.join(', '));
    process.exit(1);
  }
})();
