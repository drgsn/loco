// Commit & push: commits the reviewed work with a message Claude drafts, then pushes the branch.
import { state, emit } from './state.js';
import { h, icon, api, plural, modKey } from './util.js';
import { toast, modal } from './popups.js';

export async function openCommitDialog() {
  let plan;
  try {
    plan = await api(`/api/commit?scope=${encodeURIComponent(state.scope)}`);
  } catch (err) {
    return toast(err.message, 'error');
  }
  if (plan.job.running) return toast(`${plan.job.step || 'Committing'}… Wait for it to finish.`);
  const commits = plan.files.length > 0;
  const target = plan.upstream || `origin/${plan.branch}`;
  const message = h('textarea', { class: 'input mono', rows: '2', placeholder: 'Claude is drafting a message…', 'aria-label': 'Commit message' });
  // submit returns true when the job started, so the dialog can close.
  const submit = async () => {
    if (plan.blocker) return false;
    if (commits && !message.value.trim()) {
      toast('Write a commit message', 'error');
      return false;
    }
    try {
      await api('/api/commit', { method: 'POST', body: { scope: state.scope, message: message.value } });
      return true;
    } catch (err) {
      toast(err.message, 'error');
      return false;
    }
  };
  const close = modal({
    title: 'Commit & push',
    body: h('div', { class: 'stack' },
      plan.blocker ? h('div', { class: 'alert warn', role: 'alert' }, icon('comment'), plan.blocker) : null,
      h('p', {}, commits
        ? `Commits ${plural(plan.files.length, 'file')} on ${plan.branch} and pushes to ${target}.`
        : `Nothing to commit. Pushes ${plan.branch} to ${target}.`),
      commits ? message : null,
      commits ? fileList(plan.files) : null),
    actions: [{ label: 'Cancel' }, { label: commits ? 'Commit & push' : 'Push', primary: true, disabled: !!plan.blocker, run: submit }],
  });
  let sending = false;
  message.addEventListener('keydown', async (e) => {
    e.stopPropagation();
    if (e.key !== 'Enter' || !modKey(e)) return;
    e.preventDefault();
    if (sending) return;
    sending = true;
    try {
      if (await submit()) close();
    } finally {
      sending = false;
    }
  });
  if (commits && !plan.blocker) draftMessage(message);
}

function fileList(files) {
  return h('ul', { class: 'commit-files' }, files.map((f) => h('li', {},
    h('span', { class: `st st-${f.status}` }, f.untracked ? 'U' : f.status), h('span', {}, f.path))));
}

async function draftMessage(textarea) {
  textarea.focus();
  try {
    const { message } = await api('/api/commit/draft', { method: 'POST', body: { scope: state.scope } });
    if (!textarea.value) textarea.value = message; // Keep what the user typed while Claude drafted.
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    textarea.placeholder = 'Commit message';
  }
}

// onCommitJob shows the job in the top bar and tells the user how it ended.
export function onCommitJob(job) {
  const wasRunning = state.commit.running;
  state.commit = job;
  emit('commit');
  if (!wasRunning || job.running) return;
  if (!job.error) return toast(`Pushed ${job.commit} to ${job.remote}`, 'ok');
  modal({
    title: 'Commit & push failed',
    body: h('div', { class: 'stack' }, h('p', {}, job.error), job.output ? h('pre', { class: 'commit-output' }, job.output) : null),
    actions: [{ label: 'Close', primary: true }],
  });
}
