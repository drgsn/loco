import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { test, expect, git } from '../fixtures.mjs';
import { openDiff, commentOn, apiPost } from './helpers.mjs';

const BRANCH = 'feature/scaled-add';

function addRemote(app) {
  const remote = path.join(app.dir, 'remote.git');
  git(app.dir, 'init', '-q', '--bare', remote);
  git(app.repo, 'remote', 'add', 'origin', remote);
  return remote;
}

const inRemote = (remote, ...args) => execFileSync('git', ['--git-dir', remote, ...args], { encoding: 'utf8' }).trim();
const commitDialog = (page) => page.getByRole('dialog', { name: 'Commit & push' });

test('given untracked work and a remote, when I approve and edit the drafted message, then the commit is pushed with my message', async ({ page, app }) => {
  const remote = addRemote(app);
  await page.goto(app.url);

  await page.getByRole('button', { name: /Submit review/ }).click();
  const submit = page.getByRole('dialog', { name: 'Submit review' });
  await submit.getByText('Approve', { exact: true }).click();
  await submit.getByRole('button', { name: 'Submit review' }).click();

  const message = commitDialog(page).getByRole('textbox', { name: 'Commit message' });
  await expect(message).toHaveValue('Fix the sign in add');
  await expect(commitDialog(page)).toContainText('notes/todo.md');
  await message.fill('Add todo notes');
  await commitDialog(page).getByRole('button', { name: 'Commit & push' }).click();

  await expect(page.locator('.toast', { hasText: 'Pushed' })).toBeVisible();
  expect(inRemote(remote, 'log', '-1', '--format=%s', BRANCH)).toBe('Add todo notes');
  expect(inRemote(remote, 'show', '--format=', '--name-only', BRANCH)).toBe('notes/todo.md');
});

test('given an open comment, when I open Commit & push, then it asks me to resolve it and the server refuses', async ({ page, app }) => {
  addRemote(app);
  await openDiff(page, app);
  await commentOn(page, 13, 'Fix the sign');

  await page.getByRole('button', { name: 'Commit & push' }).click();

  await expect(commitDialog(page).getByRole('alert')).toHaveText('Resolve the open comment first.');
  await expect(commitDialog(page).getByRole('button', { name: 'Commit & push' })).toBeDisabled();
  const res = await apiPost(page, app, '/api/commit', { scope: 'branch', message: 'Sneak it in' });
  expect(res.status()).toBe(409);
});

test('given the base branch is checked out, when I ask to commit, then the server refuses', async ({ page, app }) => {
  git(app.repo, 'checkout', '-q', 'main');

  const res = await apiPost(page, app, '/api/commit', { scope: 'uncommitted', message: 'Straight to main' });

  expect(res.status()).toBe(409);
  expect((await res.json()).error).toContain('You are on main');
});

test('given no remote, when I commit and push, then the failure shows with the git output', async ({ page, app }) => {
  await page.goto(app.url);

  await page.getByRole('button', { name: 'Commit & push' }).click();
  await expect(commitDialog(page).getByRole('textbox', { name: 'Commit message' })).toHaveValue('Fix the sign in add');
  await commitDialog(page).getByRole('button', { name: 'Commit & push' }).click();

  const failure = page.getByRole('dialog', { name: 'Commit & push failed' });
  await expect(failure).toContainText('is saved locally, but git push failed');
  await expect(failure.locator('.commit-output')).toContainText('origin');
});
