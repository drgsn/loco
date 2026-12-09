import fs from 'node:fs';
import { test, expect } from '../fixtures.mjs';
import { CALC, openDiff, commentOn, newLine, apiPost } from './helpers.mjs';

test('given a diff, when I comment on a line and reload, then the thread stays on that line', async ({ page, app }) => {
  await openDiff(page, app);
  await commentOn(page, 13, 'Why subtract here?');

  await page.reload();
  const thread = page.locator('#editor .thread', { hasText: 'Why subtract here?' });
  await expect(thread).toBeVisible();
  await expect(thread.locator('.thread-where')).toContainText('13');
  await expect(page.locator('#sidebar .node', { hasText: 'Calculator.java' }).locator('.thread-count')).toHaveText('1');
});

test('given a diff, when I drag across line numbers, then the comment covers the range', async ({ page, app }) => {
  await openDiff(page, app);
  await commentOn(page, 132, 'Name this scaleValue.', { endLine: 135 });
  await expect(page.locator('#editor .thread', { hasText: 'scaleValue' }).locator('.thread-where')).toContainText('132');
  await expect(page.locator('#editor .thread', { hasText: 'scaleValue' }).locator('.thread-where')).toContainText('135');
  await expect(newLine(page, 134)).toHaveClass(/commented/);
});

test('given a thread, when I reply, edit, resolve, and unresolve, then the thread shows each step', async ({ page, app }) => {
  await openDiff(page, app);
  await commentOn(page, 13, 'First note');
  const id = await page.locator('#editor .thread', { hasText: 'First note' }).getAttribute('id');
  const thread = page.locator(`#${id}`);

  await thread.getByRole('button', { name: 'Reply…' }).click();
  await thread.locator('textarea').fill('Second note');
  await thread.getByRole('button', { name: 'Reply', exact: true }).click();
  await expect(thread.locator('.comment')).toHaveCount(2);

  await thread.locator('.comment', { hasText: 'Second note' }).hover();
  await thread.locator('.comment', { hasText: 'Second note' }).getByRole('button', { name: 'Edit comment' }).click();
  await thread.locator('textarea').fill('Second note, edited');
  await thread.getByRole('button', { name: 'Save' }).click();
  await expect(thread).toContainText('Second note, edited');

  await thread.getByRole('button', { name: 'Resolve' }).click();
  await expect(thread.locator('.pill.ok')).toHaveText('Resolved');
  await expect(page.locator('#topbar #open-count')).toHaveText('');

  await thread.getByRole('button', { name: /Show 2 comments/ }).click();
  await thread.getByRole('button', { name: 'Unresolve' }).click();
  await expect(thread.locator('.pill.ok')).toHaveCount(0);
  await expect(page.locator('#topbar #open-count')).toHaveText('1');
});

test('given a comment, when I delete it, then the thread disappears', async ({ page, app }) => {
  await openDiff(page, app);
  await commentOn(page, 13, 'Delete me');
  const comment = page.locator('#editor .comment', { hasText: 'Delete me' });
  await comment.hover();
  await comment.getByRole('button', { name: 'Delete comment' }).click();
  await expect(page.locator('#editor .thread')).toHaveCount(0);
});

test('given four changed files, when I mark one viewed, then the progress counts it and survives reload', async ({ page, app }) => {
  await openDiff(page, app);
  await expect(page.locator('#sidebar')).toContainText('0/4 viewed');
  await page.locator('#editor .viewed-toggle').click();
  await expect(page.locator('#sidebar')).toContainText('1/4 viewed');
  await expect(page.locator('#sidebar .node', { hasText: 'Calculator.java' })).toHaveClass(/viewed/);
  await page.reload();
  await expect(page.locator('#sidebar')).toContainText('1/4 viewed');
});

test('given a viewed file, when the file changes on disk, then the viewed mark turns stale', async ({ page, app }) => {
  await openDiff(page, app);
  await page.locator('#editor .viewed-toggle').click();
  await expect(page.locator('#sidebar')).toContainText('1/4 viewed');
  fs.appendFileSync(`${app.repo}/${CALC}`, '// touched\n');
  await expect(page.locator('#sidebar')).toContainText('0/4 viewed', { timeout: 8000 });
  await expect(page.locator('#editor .viewed-toggle')).toHaveClass(/stale/);
});

test('given a collapsed gap, when I click it, then the hidden lines appear', async ({ page, app }) => {
  await openDiff(page, app);
  await expect(newLine(page, 60)).toHaveCount(0);
  await page.locator('#editor .gap', { hasText: '112 unchanged lines' }).click();
  await expect(newLine(page, 60)).toBeVisible();
});

test('given the split mode, when I switch, then old and new lines sit side by side', async ({ page, app }) => {
  await openDiff(page, app);
  await page.locator('#editor .segmented').getByRole('button', { name: 'Split' }).click();
  await expect(page.locator('.code-view.split')).toBeVisible();
  const row = page.locator('.code-view.split .r', { hasText: 'return a + b;' });
  await expect(row).toContainText('scaled(a - b)');
});

test('given an open comment box, when a review update arrives while I type in chat, then the chat keeps focus', async ({ page, app }) => {
  await openDiff(page, app);
  await newLine(page, 13).locator('.gn').click();
  await expect(page.locator('#editor .composer textarea')).toBeFocused();
  const chat = page.getByRole('textbox', { name: 'Message Claude' });
  await chat.click();
  await chat.pressSequentially('hel');

  const res = await apiPost(page, app, '/api/threads', { path: CALC, side: 'new', start: 16, end: 16, body: 'From elsewhere' });
  expect(res.ok()).toBe(true);
  await expect(page.locator('#editor .thread', { hasText: 'From elsewhere' })).toBeVisible();

  await page.keyboard.type('lo'); // keyboard, not the locator: the locator would focus the chat first
  await expect(chat).toBeFocused();
  await expect(chat).toHaveValue('hello');
});
