import { execFileSync } from 'node:child_process';
import { expect } from '../fixtures.mjs';

export const CALC = 'src/main/java/demo/Calculator.java';

export async function openDiff(page, app, name = 'Calculator.java') {
  await page.goto(app.url);
  await page.locator('#sidebar .node', { hasText: name }).click();
  await expect(page.locator('.code-view')).toBeVisible();
}

export const changedNames = (page) => page.locator('#sidebar .node.file .node-name');
export const scopeButton = (page) => page.locator('#scope-btn');

export const revParse = (repo, rev) => execFileSync('git', ['rev-parse', rev], { cwd: repo, encoding: 'utf8' }).trim();

// apiPost sends a write the way the page does, with the Origin header the server checks.
export const apiPost = (page, app, url, data) => page.request.post(`${app.url}${url}`, { headers: { Origin: app.url.replace(/\/$/, '') }, data });

export const reviewThreads = async (page, app) => (await (await page.request.get(`${app.url}/api/review`)).json()).threads;

export const newLine = (page, n) => page.locator(`#editor .r[data-n="${n}"]`).first();

export async function commentOn(page, line, text, { button = 'Comment', endLine, match = text } = {}) {
  const gutter = newLine(page, line).locator('.gn');
  if (endLine) {
    await gutter.hover();
    await page.mouse.down();
    await newLine(page, endLine).locator('.gn').hover();
    await page.mouse.up();
  } else {
    await gutter.click();
  }
  const composer = page.locator('#editor .composer');
  await composer.locator('textarea').fill(text);
  await composer.getByRole('button', { name: button, exact: true }).click();
  await expect(page.locator('#editor .thread', { hasText: match })).toBeVisible();
}
