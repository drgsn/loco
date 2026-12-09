// Design review captures. Run with SHOTS=<dir> to write them; skipped otherwise.
import { test, expect } from '../fixtures.mjs';
import { openDiff, commentOn, newLine } from './helpers.mjs';

const dir = process.env.SHOTS;

for (const theme of ['light', 'dark']) {
  test(`screens in ${theme} theme`, async ({ page, app }) => {
    test.skip(!dir, 'set SHOTS to capture screenshots');
    await page.emulateMedia({ colorScheme: theme });
    await openDiff(page, app);
    await expect(page.locator('#statusbar')).toContainText('symbols');
    await commentOn(page, 13, 'Subtracting here breaks `add`. Use `a + b`, and see [the caller](src/main/java/demo/App.java#L6).', { match: 'Subtracting here breaks' });
    await page.locator('#chat textarea').fill('Why does `scaled` exist?');
    await page.locator('#chat textarea').press('Enter');
    await expect(page.locator('#chat .msg.assistant').last()).toContainText('Mode: edit');
    await newLine(page, 133).locator('.i', { hasText: 'scaled' }).click();
    await page.screenshot({ path: `${dir}/${theme}-review.png`, animations: 'disabled' });

    await newLine(page, 13).locator('.i', { hasText: 'scaled' }).hover();
    await expect(page.locator('.quickdoc')).toBeVisible();
    await page.screenshot({ path: `${dir}/${theme}-quickdoc.png`, animations: 'disabled' });
    await page.mouse.move(5, 500);
    await expect(page.locator('.quickdoc')).toHaveCount(0);

    await page.keyboard.press('Alt+F7');
    await expect(page.locator('#bottom')).toContainText('Calculator.java');
    await page.locator('#editor .segmented').getByRole('button', { name: 'Split' }).click();
    await page.screenshot({ path: `${dir}/${theme}-split-usages.png`, animations: 'disabled' });

    await page.keyboard.press('Shift');
    await page.keyboard.press('Shift');
    await page.getByRole('dialog').locator('input').fill('calc');
    await expect(page.getByRole('dialog').locator('.qp-item').first()).toBeVisible();
    await page.screenshot({ path: `${dir}/${theme}-search.png`, animations: 'disabled' });
    await page.keyboard.press('Escape');

    await page.getByRole('button', { name: /Submit review/ }).click();
    await expect(page.getByRole('dialog', { name: 'Submit review' })).toBeVisible();
    await page.screenshot({ path: `${dir}/${theme}-submit.png`, animations: 'disabled' });
  });
}
