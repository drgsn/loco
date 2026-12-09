import { test, expect, mod } from '../fixtures.mjs';
import { CALC, openDiff, newLine, apiPost } from './helpers.mjs';

const hash = (page) => page.evaluate(() => decodeURIComponent(location.hash));

async function waitForIndex(page) {
  await expect(page.locator('#statusbar')).toContainText('symbols');
}

test('given the app, when I press Shift twice and search a class, then Enter opens it', async ({ page, app }) => {
  await page.goto(app.url);
  await waitForIndex(page);
  await page.locator('body').click();
  await page.keyboard.press('Shift');
  await page.keyboard.press('Shift');
  const picker = page.getByRole('dialog');
  await picker.locator('input').fill('Calc');
  await expect(picker.locator('.qp-item').first()).toContainText('Calculator');
  await page.keyboard.press('Enter');
  await expect.poll(() => hash(page)).toContain('Calculator.java');
});

test('given Go to File, when I type name:line, then the file opens at that line', async ({ page, app }) => {
  await page.goto(app.url);
  await page.locator('body').click();
  await page.keyboard.press(`${mod}+p`);
  await page.getByRole('dialog').locator('input').fill('App.java:6');
  await page.keyboard.press('Enter');
  await expect.poll(() => hash(page)).toMatch(/App\.java.*L=6/);
  await expect(page.locator('#editor .r', { hasText: 'calculator.add' })).toBeInViewport();
});

test('given Go to Symbol, when I type CamelCase humps, then the method is found', async ({ page, app }) => {
  await page.goto(app.url);
  await waitForIndex(page);
  await page.locator('body').click();
  await page.keyboard.press(`${mod}+o`);
  await page.getByRole('dialog').locator('input').fill('buRe');
  await expect(page.getByRole('dialog').locator('.qp-item').first()).toContainText('build_report');
  await page.keyboard.press('Enter');
  await expect.poll(() => hash(page)).toContain('report.py');
});

test('given a call site, when I Mod+click the name and go back, then I land on the declaration and return', async ({ page, app }) => {
  await openDiff(page, app);
  await waitForIndex(page);
  const before = await hash(page);
  await newLine(page, 13).locator('.i', { hasText: 'scaled' }).click({ modifiers: [mod] });
  await expect.poll(() => hash(page)).toMatch(/Calculator\.java.*L=133/);
  await page.keyboard.press(`${mod}+BracketLeft`);
  await expect.poll(() => hash(page)).toMatch(new RegExp(`^${before.replace(/[.?]/g, '\\$&')}(\\?L=\\d+)?$`));
  expect(await hash(page)).not.toContain('L=133');
});

test('given a method name, when I press Alt+F7, then the usages panel lists the call in App.java', async ({ page, app }) => {
  await openDiff(page, app);
  await newLine(page, 12).locator('.i', { hasText: 'add' }).click();
  await page.keyboard.press('Alt+F7');
  const panel = page.locator('#bottom');
  await expect(panel).toBeVisible();
  await expect(panel).toContainText('App.java');
  await panel.locator('.usage-file', { hasText: 'App.java' }).locator('.usage').click();
  await expect.poll(() => hash(page)).toContain('App.java');
});

test('given an identifier, when I hover it, then quick documentation shows its declaration', async ({ page, app }) => {
  await openDiff(page, app);
  await waitForIndex(page);
  await newLine(page, 13).locator('.i', { hasText: 'scaled' }).hover();
  const doc = page.locator('.quickdoc');
  await expect(doc).toBeVisible();
  await expect(doc).toContainText('int scaled(int value)');
  await expect(doc).toContainText('Multiplies a value by the scale');
});

test('given a diff, when I press F7, then the view moves through the changes and on to the next file', async ({ page, app }) => {
  await openDiff(page, app, 'main.go');
  await page.locator('#editor .scroller').click();
  await page.keyboard.press('F7');
  await page.keyboard.press('F7');
  await expect.poll(() => hash(page)).not.toContain('main.go');
});

test('given two files opened, when I use Recent Files, then the previous file is first', async ({ page, app }) => {
  await openDiff(page, app);
  await page.locator('#sidebar .node', { hasText: 'report.py' }).click();
  await page.keyboard.press(`${mod}+e`);
  await expect(page.getByRole('dialog').locator('.qp-item').first()).toContainText('Calculator.java');
});

test('given open comments in two files, when I press F2 and Shift+F2, then each comment opens in file order and the list wraps', async ({ page, app }) => {
  await page.goto(app.url);
  const post = (data) => apiPost(page, app, '/api/threads', data);
  await post({ path: CALC, side: 'new', start: 13, end: 13, body: 'Calc comment' });
  await post({ path: 'cmd/main.go', side: 'new', start: 6, end: 6, body: 'Go comment' });
  await expect(page.locator('#statusbar')).toContainText('2 open comments');
  const shown = (text) => page.locator('#editor .thread', { hasText: text });

  await page.keyboard.press('F2');
  await expect(shown('Go comment')).toBeVisible();
  await page.keyboard.press('F2');
  await expect(shown('Calc comment')).toBeVisible();
  await page.keyboard.press('F2');
  await expect(shown('Go comment')).toBeVisible();
  await page.keyboard.press('Shift+F2');
  await expect(shown('Calc comment')).toBeVisible();

  await page.locator('#statusbar').getByRole('button', { name: /open comments/ }).click();
  await expect(page.locator('#comment-position')).toHaveText('2 of 2 open');
});
