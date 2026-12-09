import fs from 'node:fs';
import path from 'node:path';
import { test, expect, git } from '../fixtures.mjs';
import { CALC, changedNames, scopeButton, revParse, apiPost, reviewThreads } from './helpers.mjs';

const url = (n) => `https://github.com/acme/demo/pull/${n}`;

function comment(login, body, n, extra = {}) {
  return { author: { login }, body, createdAt: '2026-11-01T10:00:00Z', url: `${url(n)}#c-${login}`, ...extra };
}

function details(threads = [], conversation = { comments: [], reviews: [] }) {
  return {
    reviewThreads: { nodes: threads },
    comments: { nodes: conversation.comments },
    reviews: { nodes: conversation.reviews },
  };
}

// Builds a stack of three PRs around the fixture branch: feature/lower <- feature/scaled-add <- feature/upper.
function makeStack(app) {
  git(app.repo, 'checkout', '-q', '-b', 'feature/lower', 'main');
  fs.writeFileSync(path.join(app.repo, 'README.md'), '# demo\n\nLower PR.\n');
  git(app.repo, 'commit', '-q', '-am', 'lower');
  git(app.repo, 'checkout', '-q', 'feature/scaled-add');
  git(app.repo, 'rebase', '-q', 'feature/lower');
  git(app.repo, 'checkout', '-q', '-b', 'feature/upper');
  fs.mkdirSync(path.join(app.repo, 'docs'));
  fs.writeFileSync(path.join(app.repo, 'docs/upper.md'), '# Upper\n\nTeh upper PR.\n');
  git(app.repo, 'add', 'docs/upper.md');
  git(app.repo, 'commit', '-q', '-m', 'upper');
  git(app.repo, 'checkout', '-q', 'feature/scaled-add');
  const pr = (number, base, head, title) => ({
    number, title, url: url(number), isDraft: false,
    baseRefName: base, headRefName: head, baseRefOid: revParse(app.repo, base), headRefOid: revParse(app.repo, head),
  });
  const line = (path, n, ...comments) => ({
    id: `PRRT_${n}`, isResolved: false, path, line: n, startLine: null, originalLine: n, originalStartLine: null,
    diffSide: 'RIGHT', subjectType: 'LINE', comments: { nodes: comments },
  });
  fs.writeFileSync(app.ghFixture, JSON.stringify({
    prs: [
      pr(10, 'main', 'feature/lower', 'Lower'),
      pr(11, 'feature/lower', 'feature/scaled-add', 'Scaled add'),
      pr(12, 'feature/scaled-add', 'feature/upper', 'Upper docs'),
    ],
    details: {
      10: details(),
      11: details([line(CALC, 13, comment('octo', 'The sign looks wrong.', 11))], {
        comments: [comment('octo', 'Looks good overall.', 11)],
        reviews: [comment('hubber', '', 11, { state: 'APPROVED', createdAt: '2026-11-01T09:00:00Z' })],
      }),
      12: details([line('docs/upper.md', 3, comment('hubber', 'Typo: Teh.', 12))]),
    },
  }));
}

async function syncAndOpen(page, app) {
  await page.goto(app.url);
  await page.locator('#github-refresh').click();
  await expect(page.locator('#pr-chip .pr-link')).toHaveText('#11');
}

test('given no open PR, when lreview syncs, then the top bar says so', async ({ page, app }) => {
  await page.goto(app.url);

  await expect(page.locator('#pr-chip')).toContainText('No open PR');
});

test('given a PR in a stack, when lreview syncs, then the branch is compared with the PR base', async ({ page, app }) => {
  makeStack(app);

  await syncAndOpen(page, app);

  await expect(page.locator('#stackbar .stack-pr.on code')).toHaveText('#11');
  await expect(scopeButton(page)).toContainText('feature/lower');
  await expect(changedNames(page)).not.toContainText(['README.md']);
  await expect(changedNames(page)).toContainText(['Calculator.java']);
});

test('given a thread on the own PR, when I open the file, then it shows inline and read-only', async ({ page, app }) => {
  makeStack(app);
  await syncAndOpen(page, app);

  await page.locator('#sidebar .node', { hasText: 'Calculator.java' }).click();

  const thread = page.locator('#editor .thread', { hasText: 'The sign looks wrong.' });
  await expect(thread).toBeVisible();
  await expect(thread.locator('.pill.github')).toHaveText('GitHub #11');
  await expect(thread.locator('.comment-meta b').first()).toHaveText('@octo');
  await expect(thread.locator('.fake-input')).toHaveCount(0);
  await expect(thread.getByRole('link', { name: 'Reply on GitHub' })).toHaveAttribute('href', `${url(11)}#c-octo`);
  const id = (await reviewThreads(page, app))[0].id;
  const reply = await apiPost(page, app, `/api/threads/${id}/comments`, { body: 'local reply' });
  expect(reply.status()).toBe(409);
});

test('given a thread on another PR of the stack, when I click it, then that PR opens in its own scope', async ({ page, app }) => {
  makeStack(app);
  await syncAndOpen(page, app);
  await page.locator('#side-tab-threads').click();

  await page.locator('#side-body .thread-item', { hasText: 'Typo: Teh.' }).click();

  await expect(scopeButton(page)).toContainText('#12');
  await expect(page.locator('#editor .thread', { hasText: 'Typo: Teh.' })).toBeVisible();
  await page.locator('#side-tab-changes').click();
  await expect(changedNames(page)).toHaveText(['upper.md']);
});

test('given a PR conversation, when I open it on the Comments tab, then comments and verdicts show oldest first', async ({ page, app }) => {
  makeStack(app);
  await syncAndOpen(page, app);
  await page.locator('#side-tab-threads').click();

  await page.locator('.conversation summary').click();

  const comments = page.locator('.conversation .comment');
  await expect(comments).toHaveCount(2);
  await expect(comments.first().locator('.pill.ok')).toHaveText('Approved');
  await expect(comments.nth(1)).toContainText('Looks good overall.');
});

test('given a PR stack, when I step through the stack bar, then each PR shows only its own changes', async ({ page, app }) => {
  makeStack(app);
  await syncAndOpen(page, app);
  const bar = page.locator('#stackbar');
  await expect(bar.locator('.stack-pr code')).toHaveText(['#10', '#11', '#12']);
  await expect(bar.locator('.stack-pr.on code')).toHaveText('#11');
  await expect(bar.locator('.stack-pr', { hasText: '#12' }).locator('.stack-count')).toHaveText('1');

  await bar.getByRole('button', { name: 'Upper PR in stack' }).click();

  await expect(bar.locator('.stack-pr.on code')).toHaveText('#12');
  await expect(changedNames(page)).toHaveText(['upper.md']);

  await page.keyboard.press('Alt+BracketLeft');
  await page.keyboard.press('Alt+BracketLeft');

  await expect(bar.locator('.stack-pr.on code')).toHaveText('#10');
  await expect(changedNames(page)).toHaveText(['README.md']);
});

test('given threads on several PRs of the stack, when I open the Comments tab, then they are grouped by PR top first', async ({ page, app }) => {
  makeStack(app);
  await syncAndOpen(page, app);

  await page.locator('#side-tab-threads').click();

  await expect(page.locator('#side-body .pr-group-head code')).toHaveText(['#12', '#11']);
  await expect(page.locator('#side-body .thread-item').first()).toContainText('Typo: Teh.');
  await page.locator('#side-body .pr-group-head', { hasText: '#12' }).click();
  await expect(scopeButton(page)).toContainText('#12');
});
