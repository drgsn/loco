import { test, expect } from '../fixtures.mjs';

test('given a feature branch, when the app opens, then it lists the changed files without errors', async ({ page, app }) => {
  await page.goto(app.url);
  const tree = page.locator('#sidebar');
  await expect(tree.getByText('Calculator.java')).toBeVisible();
  await expect(tree.getByText('report.py')).toBeVisible();
  await expect(tree.getByText('todo.md')).toBeVisible();
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/smoke-empty.png` });
  await tree.getByText('Calculator.java').click();
  await expect(page.locator('.code-view')).toBeVisible();
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/smoke-diff.png` });
});
