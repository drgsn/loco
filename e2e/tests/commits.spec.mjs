import fs from 'node:fs';
import path from 'node:path';
import { test, expect, git } from '../fixtures.mjs';
import { CALC, commentOn, changedNames, scopeButton, revParse, reviewThreads } from './helpers.mjs';

// The fixture branch has one commit, "scaled add". Each test adds "readme note" on top.
function addSecondCommit(app) {
  fs.writeFileSync(path.join(app.repo, 'README.md'), '# demo\n\nA second line.\n');
  git(app.repo, 'commit', '-q', '-am', 'readme note');
  return { first: revParse(app.repo, 'HEAD~1'), second: revParse(app.repo, 'HEAD') };
}

async function pickScope(page, name) {
  await scopeButton(page).click();
  await page.getByRole('menuitem', { name }).click();
}

async function openChangedFile(page, name) {
  await page.locator('#sidebar .node', { hasText: name }).click();
  await expect(page.locator('.code-view')).toBeVisible();
}

test('given two commits, when I pick one and step through, then each shows only its own files', async ({ page, app }) => {
  addSecondCommit(app);
  await page.goto(app.url);

  await pickScope(page, /scaled add/);

  await expect(scopeButton(page)).toContainText('scaled add');
  await expect(changedNames(page)).toHaveText(['main.go', 'Calculator.java', 'report.py']);

  await page.getByRole('button', { name: 'Next commit' }).click();

  await expect(scopeButton(page)).toContainText('readme note');
  await expect(changedNames(page)).toHaveText(['README.md']);

  await page.getByRole('button', { name: 'Next commit' }).click();

  await expect(page.locator('.toast', { hasText: 'This is the last commit' })).toBeVisible();
  await expect(scopeButton(page)).toContainText('readme note');
});

test('given a comment on a commit, when I switch to the branch, then it leaves the diff and the Comments tab brings me back', async ({ page, app }) => {
  const { first } = addSecondCommit(app);
  await page.goto(app.url);
  await pickScope(page, /scaled add/);
  await openChangedFile(page, 'Calculator.java');

  await commentOn(page, 13, 'Sign is wrong here');

  expect((await reviewThreads(page, app))[0]).toMatchObject({ path: CALC, side: 'new', ref: first });
  await expect(page.locator('#editor .thread .pill', { hasText: `commit ${first.slice(0, 7)}` })).toBeVisible();

  await pickScope(page, /Branch changes/);
  await openChangedFile(page, 'Calculator.java');

  await expect(page.locator('#editor .code-view .thread')).toHaveCount(0);
  await expect(page.locator('#editor .outdated-banner summary')).toContainText('1 thread not shown inline');

  await page.locator('#sidebar .side-tab', { hasText: 'Comments' }).click();
  await page.locator('#sidebar .thread-item', { hasText: 'Sign is wrong here' }).click();

  await expect(scopeButton(page)).toContainText('scaled add');
  await expect(page.locator('#editor .code-view .thread', { hasText: 'Sign is wrong here' })).toBeVisible();
});

test('given commit scope, when Claude reviews, then it reads that commit and pins its comments to it', async ({ page, app }) => {
  const { first } = addSecondCommit(app);
  await page.goto(app.url);
  await pickScope(page, /scaled add/);

  await page.getByRole('button', { name: 'Claude review' }).click();

  await expect.poll(async () => (await reviewThreads(page, app)).length).toBe(1);
  expect((await reviewThreads(page, app))[0]).toMatchObject({ path: CALC, side: 'new', ref: first, startLine: 13 });
  const call = app.claudeCalls().at(-1);
  expect(call.prompt).toContain(`git show ${first.slice(0, 7)}`);
  expect(call.systemPrompt).toContain(`Review scope: commit ${first.slice(0, 7)}`);
});
