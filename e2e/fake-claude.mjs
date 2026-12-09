#!/usr/bin/env node
// Stand-in for the Claude Code CLI. It speaks the same stream-json protocol and logs each call.
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const prompt = fs.readFileSync(0, 'utf8');
const systemPrompt = args[args.indexOf('--append-system-prompt') + 1];
if (process.env.FAKE_CLAUDE_LOG) {
  fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ args, prompt, systemPrompt }) + '\n');
}

// lreview drafts commit messages with plain text output.
if (args.includes('text')) {
  process.stdout.write('Fix the sign in add\n');
  process.exit(0);
}

const emit = (event) => process.stdout.write(JSON.stringify(event) + '\n');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sessionId = 'fake-session-1';

async function streamText(text) {
  for (const chunk of text.match(/[\s\S]{1,12}/g)) {
    emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: chunk } } });
    await sleep(15);
  }
  emit({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
}

function toolUse(name, input) {
  emit({ type: 'assistant', message: { content: [{ type: 'tool_use', name, input }] } });
}

async function fixThreads() {
  const threads = [...prompt.matchAll(/Review thread (\S+) on ([^#\s]+)#L/g)];
  for (const file of new Set(threads.map(([, , file]) => file))) {
    const abs = path.join(process.cwd(), file);
    fs.writeFileSync(abs, fs.readFileSync(abs, 'utf8').replace('a - b', 'a + b'));
    toolUse('Edit', { file_path: abs });
  }
  const replies = threads.map(([, id]) => ({ thread: id, reply: 'Changed `a - b` to `a + b`.' }));
  await streamText('Fixed the sign in `add`.\n\n```lreview-replies\n' + JSON.stringify(replies) + '\n```');
}

async function reviewChanges() {
  const file = 'src/main/java/demo/Calculator.java';
  const lines = fs.readFileSync(path.join(process.cwd(), file), 'utf8').split('\n');
  const line = lines.findIndex((l) => l.includes('a - b')) + 1;
  toolUse('Bash', { command: 'git diff main' });
  const comments = line > 0 ? [{ path: file, line, body: '`add` subtracts. Use `a + b`.' }] : [];
  await streamText('One defect found.\n\n```lreview-comments\n' + JSON.stringify(comments) + '\n```');
}

async function proposeRuleEdits() {
  const edits = [
    { path: '~/.claude/CLAUDE.md', find: '- Old rule', replace: '- New rule\n- Old rule' },
    { path: '~/.claude/settings.json', find: '', replace: '{}' },
  ];
  await streamText('Here is the rule.\n\n```lreview-edits\n' + JSON.stringify(edits) + '\n```');
}

async function chat() {
  if (prompt.includes('SLOW')) {
    await streamText('Thinking slowly');
    await sleep(60_000);
    return;
  }
  toolUse('Read', { file_path: path.join(process.cwd(), 'src/main/java/demo/Calculator.java') });
  await streamText(
    'The bug is in [Calculator.add](src/main/java/demo/Calculator.java#L13). ' +
      'It calls `scaled` with `a - b`.\n\n- See also `App.java`\n- Mode: ' + (args.includes('acceptEdits') ? 'edit' : 'ask'),
  );
}

emit({ type: 'system', subtype: 'init', session_id: sessionId });
if (prompt.includes('The reviewer requests changes')) await fixThreads();
else if (prompt.includes('Review the local changes')) await reviewChanges();
else if (prompt.includes('Add a rule')) await proposeRuleEdits();
else await chat();
emit({ type: 'result', subtype: 'success', is_error: false, result: '', session_id: sessionId, total_cost_usd: 0.0123 });
