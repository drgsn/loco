import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '../fixtures.mjs';
import { CALC, openDiff, commentOn, newLine } from './helpers.mjs';

async function send(page, text) {
  const input = page.getByRole('textbox', { name: 'Message Claude' });
  await input.fill(text);
  await input.press('Enter');
}

const lastAssistant = (page) => page.locator('#chat .msg.assistant').last();

test('given a question, when I send it, then the answer streams in and its code link navigates', async ({ page, app }) => {
  await page.goto(app.url);
  await send(page, 'Where is the bug?');
  await expect(page.locator('#chat .msg.user')).toContainText('Where is the bug?');
  const answer = lastAssistant(page);
  await expect(answer).toContainText('Mode: edit');
  await expect(answer.locator('.tool')).toContainText('Calculator.java');
  await expect(page.locator('#statusbar')).toContainText('Claude idle');

  const [call] = app.claudeCalls();
  expect(call.prompt).toContain('Where is the bug?');
  expect(call.systemPrompt).toContain('src/main/java/demo/Calculator.java');
  expect(call.args).toEqual(expect.arrayContaining(['--permission-mode', 'acceptEdits']));
  const allowed = call.args[call.args.indexOf('--allowedTools') + 1].split(',');
  expect(allowed).toEqual(expect.arrayContaining(['Bash(git commit:*)', 'Bash(git push)', 'Bash(gh pr comment:*)']));
  expect(allowed).not.toContain('Bash(git:*)');
  expect(allowed).not.toContain('Bash(gh:*)');
  expect(allowed).not.toContain('Bash(git push:*)');
  const denied = call.args[call.args.indexOf('--disallowedTools') + 1].split(',');
  expect(denied).toEqual(expect.arrayContaining(['Write(.git/**)', 'Write(.claude/settings.json)', 'Write(.claude/hooks/**)', 'Write(.husky/**)', 'Write(.lefthook*)']));
  expect(denied).not.toContain('Write(.claude/**)');

  await answer.getByRole('link', { name: 'Calculator.add' }).click();
  await expect.poll(() => page.evaluate(() => decodeURIComponent(location.hash))).toMatch(/Calculator\.java.*L=13/);
});

test('given an earlier answer, when I send a follow-up, then Claude resumes the same session', async ({ page, app }) => {
  await page.goto(app.url);
  await send(page, 'First');
  await expect(lastAssistant(page)).toContainText('Mode: edit');
  await send(page, 'Second');
  await expect(page.locator('#chat .msg.assistant')).toHaveCount(2);
  await expect(lastAssistant(page)).toContainText('Mode: edit');
  const calls = app.claudeCalls();
  expect(calls[0].args).not.toContain('--resume');
  expect(calls[1].args).toEqual(expect.arrayContaining(['--resume', 'fake-session-1']));
});

test('given selected code, when I ask Claude about it, then the prompt carries the selected lines', async ({ page, app }) => {
  await openDiff(page, app);
  const start = newLine(page, 12).locator('.c');
  const end = newLine(page, 13).locator('.c');
  const a = await start.boundingBox();
  const b = await end.boundingBox();
  await page.mouse.move(a.x + 20, a.y + 8);
  await page.mouse.down();
  await page.mouse.move(b.x + 160, b.y + 8, { steps: 5 });
  await page.mouse.up();
  await page.locator('.selection-bar').getByRole('button', { name: /Ask Claude/ }).click();
  await expect(page.locator('#chat .chip')).toContainText(/Calculator\.java:12.13/);
  await send(page, 'Explain this');
  await expect(lastAssistant(page)).toContainText('Mode: edit');
  const { prompt } = app.claudeCalls()[0];
  expect(prompt).toContain(`Selected code ${CALC}#L12-L13`);
  expect(prompt).toContain('return scaled(a - b);');
});

test('given a screenshot, when I attach it, then Claude gets the image path', async ({ page, app }) => {
  await page.goto(app.url);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  await page.locator('#chat input[type=file]').setInputFiles({ name: 'shot.png', mimeType: 'image/png', buffer: png });
  await expect(page.locator('#chat .chip img')).toBeVisible();
  await send(page, 'What is in the screenshot?');
  await expect(lastAssistant(page)).toContainText('Mode: edit');
  expect(app.claudeCalls()[0].prompt).toMatch(/Attached screenshot: .*attachments\/.*\.png/);
});

test('given a thread, when I request changes, then Claude edits the file and replies in the thread', async ({ page, app }) => {
  await openDiff(page, app);
  await commentOn(page, 13, 'This must add, not subtract.');
  await page.getByRole('button', { name: /Submit review/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Submit review' });
  await expect(dialog.locator('.choice.on')).toContainText('Request changes (1 thread)');
  await dialog.getByRole('button', { name: 'Submit review' }).click();

  await expect.poll(() => app.read(CALC)).toContain('scaled(a + b)');
  await page.locator('#sidebar .side-tab', { hasText: 'Comments' }).click();
  await expect(page.locator('#sidebar .thread-item')).toContainText('2 comments');
  await expect(page.locator('#editor')).toContainText('scaled(a + b)', { timeout: 8000 });
  await page.locator('#sidebar .thread-item').click();
  await expect(page.locator('#editor .thread', { hasText: 'Changed' }).locator('.avatar.claude')).toBeVisible();
  expect(app.claudeCalls()[0].prompt).toContain('This must add, not subtract.');
});

test('given the diff, when I start a Claude review, then its findings become inline threads and it cannot edit', async ({ page, app }) => {
  await openDiff(page, app);
  await page.getByRole('button', { name: 'Claude review' }).click();
  const thread = page.locator('#editor .thread', { hasText: 'subtracts' });
  await expect(thread).toBeVisible();
  await expect(thread.locator('.thread-where')).toContainText('13');
  await expect(thread.locator('.avatar.claude')).toBeVisible();
  const { args } = app.claudeCalls()[0];
  expect(args).toEqual(expect.arrayContaining(['--permission-mode', 'dontAsk']));
  expect(args[args.indexOf('--disallowedTools') + 1]).toContain('Edit,Write');
  expect(args[args.indexOf('--allowedTools') + 1]).not.toMatch(/Bash\((git commit:\*|git push|gh pr comment:\*)\)/);
});

test('given a slow answer, when I press stop, then the run ends as stopped', async ({ page, app }) => {
  await page.goto(app.url);
  await send(page, 'SLOW please');
  await expect(lastAssistant(page)).toContainText('Thinking slowly');
  await page.getByRole('button', { name: 'Stop Claude' }).click();
  await expect(page.locator('#statusbar')).toContainText('Claude idle');
  await expect(lastAssistant(page)).not.toHaveClass(/streaming/);
});

test('given a partial file name, when I @mention it and press Enter, then the file chip is added', async ({ page, app }) => {
  await page.goto(app.url);
  const input = page.getByRole('textbox', { name: 'Message Claude' });
  await input.fill('look at @Calcu');
  await expect(page.locator('#chat .mention-item').first()).toContainText('Calculator.java');
  await input.press('Enter');
  await expect(page.locator('#chat .chip')).toContainText('Calculator.java');
});

test('given Claude proposes rule edits, when I apply the Markdown one, then only that file under ~/.claude changes', async ({ page, app }) => {
  const rules = path.join(app.home, '.claude', 'CLAUDE.md');
  fs.writeFileSync(rules, '# Rules\n- Old rule\n');
  await page.goto(app.url);

  await send(page, 'Add a rule about names');

  const card = page.locator('#chat .rule-edit');
  await expect(card).toHaveCount(1);
  await expect(page.locator('#chat .msg-error')).toContainText('settings.json');
  expect(fs.readFileSync(rules, 'utf8')).toBe('# Rules\n- Old rule\n');
  await card.getByRole('button', { name: 'Apply' }).click();
  await expect(card).toContainText('Applied');
  expect(fs.readFileSync(rules, 'utf8')).toBe('# Rules\n- New rule\n- Old rule\n');
  expect(fs.existsSync(path.join(app.home, '.claude', 'settings.json'))).toBe(false);
});
