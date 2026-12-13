import { test, expect } from './monitor-fixture';

// An example monitor: a short journey through Playwright's public TodoMVC demo, which exists for exactly this kind of use.
// Copy it and change the pages, the steps and the assertions to describe your own application.
//
// Each `timed` block becomes a step in VantageProbe (its duration is charted over time and compared with its usual), `shot` keeps a picture,
// and `capturePerf` records the page's load timings and Core Web Vitals under a label.
test.use({
  monitorMeta: {
    id: 'todo-flow',
    name: 'Todo list flow',
    suite: 'examples',
    target: 'demo.playwright.dev',
  },
});

test(
  'A todo can be added, completed, filtered and cleared',
  { tag: ['@synthetic'] },
  async ({ page, monitor }) => {
    const { timed, shot, capturePerf } = monitor;
    const newTodo = page.getByPlaceholder('What needs to be done?');
    const items = page.getByTestId('todo-item');

    await timed('0010 Open the application', async () => {
      await page.goto('/todomvc/', { waitUntil: 'domcontentloaded' });
      await expect(newTodo, 'The input for a new todo should be visible').toBeVisible();
      await capturePerf('home');
      await shot('0010-home');
    });

    await timed('0020 Add two todos', async () => {
      await newTodo.fill('Check the dashboard');
      await newTodo.press('Enter');
      await newTodo.fill('Review the alerts');
      await newTodo.press('Enter');
      await expect(items, 'Both todos should be listed').toHaveCount(2);
      await expect(page.getByTestId('todo-count')).toContainText('2 items left');
      await shot('0020-two-todos');
    });

    await timed('0030 Complete one', async () => {
      await items.first().getByRole('checkbox').check();
      await expect(items.first(), 'The first todo should be marked completed').toHaveClass(/completed/);
      await expect(page.getByTestId('todo-count')).toContainText('1 item left');
    });

    await timed('0040 Filter the list', async () => {
      await page.getByRole('link', { name: 'Active' }).click();
      await expect(items, 'Only the open todo should show under Active').toHaveCount(1);
      await page.getByRole('link', { name: 'Completed' }).click();
      await expect(items, 'Only the finished todo should show under Completed').toHaveCount(1);
      await page.getByRole('link', { name: 'All' }).click();
      await expect(items).toHaveCount(2);
    });

    await timed('0050 Clear the completed todo', async () => {
      await page.getByRole('button', { name: 'Clear completed' }).click();
      await expect(items, 'One todo should be left').toHaveCount(1);
      await shot('0050-cleared');
    });
  },
);
