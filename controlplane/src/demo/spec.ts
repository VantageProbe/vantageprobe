// The demo's browser check runs this test, so on a first look the check links to a real test
// with the same steps its history shows, instead of warning that the test is missing.
import { getRepo, orgTestsDir } from '../testrepo';

export const DEMO_SPEC = 'checkout-flow.spec.ts';

export const DEMO_SPEC_SOURCE = `import { test, expect } from './monitor-fixture';

// Sample test added with the demo data (removed with it). It walks a shop's checkout, one timed
// step per page, against the check's target (MONITOR_BASE_URL).
test('checkout flow', async ({ page, monitor }) => {
  const { timed, shot } = monitor;
  const base = process.env.MONITOR_BASE_URL ?? 'https://shop.example.com';
  await timed('0010 Open home page', async () => {
    await page.goto(base);
    await expect(page).toHaveTitle(/./);
  });
  await timed('0030 Open product page', async () => {
    await page.getByRole('link', { name: /product|shop/i }).first().click();
  });
  await timed('0050 Add to cart', async () => {
    await page.getByRole('button', { name: /add to cart/i }).click();
  });
  await timed('0080 Review cart', async () => {
    await page.getByRole('link', { name: /cart/i }).first().click();
    await expect(page.getByText(/subtotal/i)).toBeVisible();
  });
  await timed('0100 Start checkout', async () => {
    await page.getByRole('button', { name: /checkout/i }).click();
  });
  await timed('0120 Fill delivery form', async () => {
    await page.getByLabel(/email/i).fill('demo@example.com');
    await page.getByLabel(/postcode|zip/i).fill('10001');
  });
  await shot('checkout');
});
`;

/**
 * The demo test as earlier versions wrote it: it asked for fixtures the test fixture does not
 * have, so it never ran, and it read the target from a variable the agent does not set.
 */
const BROKEN_DEMO_SPEC = DEMO_SPEC_SOURCE.replace(
  'async ({ page, monitor }) => {\n  const { timed, shot } = monitor;\n',
  'async ({ page, timed, shot }) => {\n',
).replaceAll('MONITOR_BASE_URL', 'CHECK_TARGET');

/** Adds and deploys the demo test in the first team's tests, unless a test of that name is already there. */
export async function seedDemoSpec(testsDir: string): Promise<boolean> {
  const repo = await getRepo(orgTestsDir(testsDir, 'main'));
  if ((await repo.files()).some((f) => f.path === DEMO_SPEC)) {
    // the copy an earlier version wrote is put right; one a person changed is left alone
    if ((await repo.read(DEMO_SPEC).catch(() => null)) !== BROKEN_DEMO_SPEC) return false;
    await repo.write(DEMO_SPEC, DEMO_SPEC_SOURCE);
    await repo.deploy('Fix the demo checkout test', 'VantageProbe demo');
    return true;
  }
  await repo.write(DEMO_SPEC, DEMO_SPEC_SOURCE);
  await repo.deploy('Add the demo checkout test', 'VantageProbe demo');
  return true;
}

/** Takes the demo test out again, only when it is still the one the demo added. */
export async function removeDemoSpec(testsDir: string): Promise<boolean> {
  const repo = await getRepo(orgTestsDir(testsDir, 'main'));
  const now = await repo.read(DEMO_SPEC).catch(() => null);
  if (now !== DEMO_SPEC_SOURCE && now !== BROKEN_DEMO_SPEC) return false;
  await repo.remove(DEMO_SPEC);
  await repo.deploy('Remove the demo checkout test', 'VantageProbe demo');
  return true;
}
