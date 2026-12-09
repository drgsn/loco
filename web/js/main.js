// Boot, live events, top bar, status bar, global shortcuts, and layout.
import { state, on, emit, loadChanges, loadReview, applyReview, loadFiles, openThreads, compareParams, isViewed, changedFile, setScope, github, stackPR,
  viewedStackPR, showStackPR, stackPRFor,
} from './state.js';
import { $, h, icon, api, qs, kbd, modKey, inTextInput, store, debounce, plural, timeAgo } from './util.js';
import { toast, modal, closeOverlay, popover, hidePopover } from './popups.js';
import {
  navigate, locFromHash, renderTabs, searchEverywhere, goToFile, goToSymbol, goToLine, recentFiles,
  fileStructure, goToDeclaration, findUsages, activeTab, openDiff,
} from './nav.js';
import { showTab, scrollToChange, askAboutSelection, setViewed, setDiffMode, toggleWrap } from './editor.js';
import { mountSidebar, revealActive, showSideTab, stepComment } from './sidebar.js';
import { mountChat, focusComposer } from './chat.js';
import { openCommitDialog, onCommitJob } from './commit.js';

const DOUBLE_SHIFT_MS = 350;

export const commands = [
  { id: 'search', label: 'Search Everywhere', keys: 'Shift Shift', icon: 'search', run: () => searchEverywhere() },
  { id: 'file', label: 'Go to File', keys: 'Mod+P', icon: 'file', run: goToFile },
  { id: 'symbol', label: 'Go to Symbol', keys: 'Mod+O', icon: 'structure', run: goToSymbol },
  { id: 'line', label: 'Go to Line', keys: 'Mod+L', icon: 'list', run: goToLine },
  { id: 'recent', label: 'Recent Files', keys: 'Mod+E', icon: 'file', run: recentFiles },
  { id: 'structure', label: 'File Structure', keys: 'Mod+F12', icon: 'structure', run: fileStructure },
  { id: 'declaration', label: 'Go to Declaration', keys: 'Mod+B', icon: 'arrowRight', run: () => withCaret((c) => goToDeclaration(c)) },
  { id: 'usages', label: 'Find Usages', keys: 'Alt+F7', icon: 'usages', run: () => withCaret((c) => findUsages(c.name)) },
  { id: 'back', label: 'Back', keys: 'Mod+[', icon: 'arrowLeft', run: () => history.back() },
  { id: 'forward', label: 'Forward', keys: 'Mod+]', icon: 'arrowRight', run: () => history.forward() },
  { id: 'next', label: 'Next Change', keys: 'F7', icon: 'chevronDown', run: () => scrollToChange(1) },
  { id: 'prev', label: 'Previous Change', keys: 'Shift+F7', icon: 'chevronUp', run: () => scrollToChange(-1) },
  { id: 'nextComment', label: 'Next Open Comment', keys: 'F2', icon: 'comment', run: () => stepComment(1) },
  { id: 'prevComment', label: 'Previous Open Comment', keys: 'Shift+F2', icon: 'comment', run: () => stepComment(-1) },
  { id: 'nextCommit', label: 'Review Next Commit', icon: 'chevronRight', run: () => stepCommit(1) },
  { id: 'prevCommit', label: 'Review Previous Commit', icon: 'chevronLeft', run: () => stepCommit(-1) },
  { id: 'upperPR', label: 'Review Upper PR in Stack', keys: 'Alt+]', icon: 'chevronRight', run: () => stepStackPR(1) },
  { id: 'lowerPR', label: 'Review Lower PR in Stack', keys: 'Alt+[', icon: 'chevronLeft', run: () => stepStackPR(-1) },
  { id: 'viewed', label: 'Toggle Viewed and Open Next File', keys: 'Alt+V', icon: 'check', run: viewedAndNext },
  { id: 'ask', label: 'Ask Claude about Selection', keys: 'Mod+I', icon: 'claude', run: askAboutSelection },
  { id: 'chat', label: 'Focus Claude Chat', keys: 'Mod+K', icon: 'claude', run: focusComposer },
  { id: 'review', label: 'Claude: Review the Changes', icon: 'sparkle', run: () => runClaudeReview() },
  { id: 'submit', label: 'Submit Review…', keys: 'Mod+Shift+Enter', icon: 'send', run: () => submitReview() },
  { id: 'commit', label: 'Commit and Push…', icon: 'send', run: () => openCommitDialog() },
  { id: 'split', label: 'Toggle Unified / Split Diff', icon: 'split', run: () => setDiffMode(state.diffMode === 'split' ? 'unified' : 'split') },
  { id: 'wrap', label: 'Toggle Soft Wrap', icon: 'wrap', run: toggleWrap },
  { id: 'reveal', label: 'Reveal File in Project Tree', icon: 'eye', run: revealActive },
  { id: 'sidebar', label: 'Toggle Sidebar', keys: 'Alt+1', icon: 'list', run: () => document.body.classList.toggle('side-hidden') },
  { id: 'chatpanel', label: 'Toggle Claude Panel', keys: 'Alt+2', icon: 'claude', run: () => document.body.classList.toggle('chat-hidden') },
  { id: 'theme', label: 'Toggle Light / Dark Theme', icon: 'moon', run: toggleTheme },
  { id: 'refresh', label: 'Refresh Changes', icon: 'refresh', run: () => refreshAll() },
  { id: 'github', label: 'Refresh from GitHub', icon: 'refresh', run: () => refreshGitHub() },
  { id: 'help', label: 'Keyboard Shortcuts', keys: '?', icon: 'keyboard', run: showShortcuts },
];

function withCaret(fn) {
  if (!state.caret) return toast('Click an identifier in the code first');
  fn(state.caret);
}

/* ---------- boot ---------- */

async function boot() {
  applyTheme(store.get('theme', 'system'));
  applyLayout();
  mountTopbar();
  mountSidebar();
  mountChat();
  renderTabs();
  showTab(null);
  bindKeys();
  bindResizers();
  try {
    await loadInfo();
    await Promise.all([loadChanges().catch(scopeFailed), loadReview(), loadFiles()]);
  } catch (err) {
    toast(`Cannot reach lreview: ${err.message}`, 'error');
  }
  const loc = locFromHash();
  if (loc) navigate(loc, { push: false });
  else showTab(null);
  connectEvents();
  renderStatus();
}

let runEvents = 0; // counts run events, so an older fetched run state never overwrites a newer event

async function loadInfo() {
  const seen = runEvents;
  const { run, commit, ...info } = await api('/api/info');
  state.info = { ...state.info, ...info };
  emit('info');
  onCommitJob(commit);
  if (runEvents === seen) {
    state.run = run;
    emit('run');
  }
}

function connectEvents() {
  const source = new EventSource('/api/events');
  let dropped = false;
  // Events sent before the stream opened are lost, so every open re-reads the state they carry.
  source.addEventListener('open', () => {
    setConn(true);
    resync(dropped);
    dropped = false;
  });
  source.addEventListener('error', () => { dropped = true; setConn(false); });
  source.addEventListener('review', (e) => applyReview(JSON.parse(e.data)));
  source.addEventListener('message', (e) => emit('message', JSON.parse(e.data)));
  source.addEventListener('commit', (e) => onCommitJob(JSON.parse(e.data)));
  source.addEventListener('run', (e) => {
    runEvents++;
    const was = state.run.running;
    state.run = JSON.parse(e.data);
    emit('run');
    if (was && !state.run.running) onWorktreeChange();
  });
  source.addEventListener('worktree', (e) => {
    const data = JSON.parse(e.data);
    if (data.branch !== state.info?.branch) {
      state.info = { ...state.info, branch: data.branch };
      emit('info');
      loadReview();
    }
    onWorktreeChange();
  });
  source.addEventListener('index', (e) => {
    const { ready, symbols } = JSON.parse(e.data);
    state.info = { ...state.info, indexReady: ready, symbols };
    renderStatus();
  });
}

const onWorktreeChange = debounce(async () => {
  await Promise.all([loadChanges().catch(scopeFailed), loadFiles().catch(() => {})]);
  emit('worktree');
}, 150);

async function resync(full) {
  try {
    await loadInfo();
    await (full ? refreshAll() : loadReview());
  } catch (err) {
    toast(`Cannot reach lreview: ${err.message}`, 'error');
  }
}

async function refreshAll() {
  await Promise.all([
    loadChanges().catch(scopeFailed),
    loadReview().catch((err) => toast(err.message, 'error')),
    loadFiles().catch((err) => toast(err.message, 'error')),
  ]);
  emit('worktree');
}

// scopeFailed falls back to the branch when the saved commit or PR is gone, for example after a rebase or a merge.
async function scopeFailed(err) {
  toast(err.message, 'error');
  if (state.scope === 'commit' || state.scope === 'pr') await setScope('branch').catch((e) => toast(e.message, 'error'));
}

// The PR base decides the branch diff, and the stack decides the PR scope. A change in either reloads the changes.
let githubKey = null;
on('review', () => {
  const gh = github();
  const key = JSON.stringify([gh.pr, gh.base, gh.stack.map((p) => p.headRefOid)]);
  if (githubKey !== null && key !== githubKey) onWorktreeChange();
  githubKey = key;
});

async function refreshGitHub() {
  const button = $('#github-refresh');
  button?.classList.add('busy');
  try {
    await api('/api/github/sync', { method: 'POST', body: {} });
    toast('Synced with GitHub', 'ok');
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    button?.classList.remove('busy');
  }
}

function setConn(ok) {
  document.body.classList.toggle('offline', !ok);
}

/* ---------- top bar ---------- */

function mountTopbar() {
  const bar = $('#topbar');
  bar.replaceChildren(
    h('div', { class: 'brand' }, h('span', { class: 'logo', 'aria-hidden': 'true' }, icon('diff')), h('span', { class: 'brand-name' }, 'lreview')),
    h('div', { class: 'repo-chip', id: 'repo-chip' }),
    h('div', { class: 'pr-chip', id: 'pr-chip' }),
    h('button', { class: 'scope-btn', id: 'scope-btn', onclick: scopeMenu, 'aria-haspopup': 'menu' }),
    h('span', { class: 'commit-step', id: 'commit-step' },
      h('button', { class: 'icon-btn', title: 'Previous commit', 'aria-label': 'Previous commit', onclick: () => stepCommit(-1) }, icon('chevronLeft')),
      h('button', { class: 'icon-btn', title: 'Next commit', 'aria-label': 'Next commit', onclick: () => stepCommit(1) }, icon('chevronRight'))),
    h('span', { class: 'grow' }),
    h('button', { class: 'search-btn', onclick: () => searchEverywhere(), 'aria-label': 'Search everywhere' }, icon('search'), h('span', {}, 'Search'), h('kbd', {}, kbd('Shift')), h('kbd', {}, kbd('Shift'))),
    h('span', { class: 'grow' }),
    h('span', { id: 'verdict' }),
    h('button', { class: 'btn claude', id: 'claude-review-btn', onclick: () => runClaudeReview(), title: 'Claude reads the diff and leaves inline comments' }, icon('sparkle'), 'Claude review'),
    h('button', { class: 'btn', id: 'commit-btn', onclick: () => openCommitDialog(), title: 'Commit the reviewed changes and push the branch' }),
    h('button', { class: 'btn primary', id: 'submit-btn', onclick: () => submitReview() }, 'Submit review', h('span', { class: 'btn-count', id: 'open-count' })),
    h('button', { class: 'icon-btn', title: 'Toggle theme', 'aria-label': 'Toggle theme', onclick: toggleTheme, id: 'theme-btn' }, icon('moon')),
    h('button', { class: 'icon-btn', title: 'Keyboard shortcuts (?)', 'aria-label': 'Keyboard shortcuts', onclick: showShortcuts }, icon('keyboard')),
    h('button', { class: 'icon-btn', title: `Toggle Claude panel (${kbd('Alt+2')})`, 'aria-label': 'Toggle Claude panel', onclick: () => document.body.classList.toggle('chat-hidden') }, icon('claude')));
  renderTopbar();
}

function scopeText() {
  const c = state.changes?.comparison;
  if (state.scope === 'uncommitted') return ['Uncommitted', 'vs HEAD'];
  if (state.scope === 'staged') return ['Staged', 'vs HEAD'];
  if (state.scope === 'commit') return ['Commit', c ? `${c.newSide.slice(0, 7)} ${c.subject}` : state.scopeCommit.slice(0, 7)];
  if (state.scope === 'pr') return ['PR', `#${state.scopePR} ${c?.subject || stackPR(state.scopePR)?.title || ''}`];
  return ['Branch', `vs ${c?.base || state.base || state.info?.defaultBase || 'main'}`];
}

function renderTopbar() {
  const chip = $('#repo-chip');
  if (chip && state.info) chip.replaceChildren(h('b', {}, state.info.repo), icon('branch'), h('span', { class: 'branch' }, state.info.branch));
  $('#pr-chip')?.replaceChildren(...prChip());
  const [label, detail] = scopeText();
  $('#scope-btn')?.replaceChildren(h('span', { class: 'scope-label' }, label), h('span', { class: 'muted' }, detail), icon('chevronDown'));
  $('#commit-step')?.toggleAttribute('hidden', state.scope !== 'commit');
  const open = openThreads().length;
  const count = $('#open-count');
  if (count) count.textContent = open ? String(open) : '';
  const verdict = $('#verdict');
  if (verdict) {
    const v = state.review.verdict;
    verdict.replaceChildren(v === 'approved' ? h('span', { class: 'pill ok', title: 'You approved these changes' }, icon('checkCircle'), 'Approved')
      : v === 'changes_requested' ? h('span', { class: 'pill warn' }, 'Changes requested') : '');
  }
  const running = state.run.running;
  $('#claude-review-btn')?.toggleAttribute('disabled', running);
  const job = state.commit;
  const commitBtn = $('#commit-btn');
  commitBtn?.toggleAttribute('disabled', job.running);
  commitBtn?.replaceChildren(...(job.running ? [h('span', { class: 'spinner sm' }), `${job.step}…`] : [icon('send'), 'Commit & push']));
}

// prChip links the branch's PR. The stack bar shows where it sits in its stack.
function prChip() {
  if (!state.info?.github) return [];
  const gh = github();
  const own = stackPR(gh.pr);
  return [
    own ? h('a', { class: 'pr-link', href: own.url, target: '_blank', rel: 'noopener noreferrer', title: own.title }, `#${own.number}`) : null,
    gh.synced && !own && !gh.error ? h('span', { class: 'muted small' }, 'No open PR') : null,
    gh.error ? h('span', { class: 'pill warn', title: gh.error }, 'GitHub sync failed') : null,
    h('button', { class: 'icon-btn sm', id: 'github-refresh', title: 'Refresh from GitHub', 'aria-label': 'Refresh from GitHub', onclick: refreshGitHub }, icon('refresh')),
  ].filter(Boolean);
}

on('info', renderTopbar);
on('changes', renderTopbar);
on('review', renderTopbar);
on('changes', renderStackBar);
on('review', renderStackBar);
on('run', renderTopbar);
on('commit', renderTopbar);

/* ---------- stack bar ---------- */

// renderStackBar shows the PR stack bottom to top above the editor. A click on a PR shows its own changes.
function renderStackBar() {
  const bar = $('#stackbar');
  if (!bar) return;
  const gh = github();
  bar.hidden = gh.stack.length < 2;
  if (bar.hidden) return;
  const viewed = viewedStackPR();
  const open = openThreads();
  const segment = (p) => {
    const count = open.filter((t) => stackPRFor(t) === p.number).length;
    const own = p.number === gh.pr;
    return h('button', {
      class: `stack-pr${p.number === viewed ? ' on' : ''}`, 'aria-current': p.number === viewed ? 'true' : null,
      title: `${p.title}\n${p.headRefName} into ${p.baseRefName}${own ? ' (this branch)' : ''}`,
      onclick: () => showStackPR(p.number).catch((err) => toast(err.message, 'error')),
    },
    own ? icon('branch') : null,
    h('code', {}, `#${p.number}`),
    h('span', { class: 'stack-title' }, p.title),
    p.isDraft ? h('span', { class: 'pill' }, 'Draft') : null,
    count ? h('span', { class: 'stack-count', title: plural(count, 'open comment') }, String(count)) : null);
  };
  const step = (delta, label, keys) => h('button', {
    class: 'icon-btn sm', title: `${label} (${kbd(keys)})`, 'aria-label': label, onclick: () => stepStackPR(delta),
  }, icon(delta > 0 ? 'chevronRight' : 'chevronLeft'));
  bar.replaceChildren(
    h('span', { class: 'stack-label' }, 'Stack'),
    h('code', { class: 'stack-base', title: 'Base branch of the stack' }, gh.stack[0].baseRefName),
    ...gh.stack.flatMap((p) => [icon('chevronRight', 'stack-sep'), segment(p)]),
    h('span', { class: 'grow' }),
    step(-1, 'Lower PR in stack', 'Alt+['), step(1, 'Upper PR in stack', 'Alt+]'));
}

// stepStackPR shows the PR below (delta -1) or above (delta 1) the one in view. When no stack PR is in view, it shows the branch's PR.
async function stepStackPR(delta) {
  const { stack, pr } = github();
  if (stack.length < 2) return toast('This branch is not part of a PR stack');
  const at = stack.findIndex((p) => p.number === viewedStackPR());
  const next = at < 0 ? stackPR(pr) : stack[at + delta];
  if (!next) return toast(delta > 0 ? 'This is the top of the stack' : 'This is the bottom of the stack');
  await showStackPR(next.number).catch((err) => toast(err.message, 'error'));
}

const branchCommits = async () => (await api(`/api/commits?${qs({ base: state.base })}`)).commits;

async function stepCommit(delta) {
  try {
    const commits = await branchCommits();
    if (!commits.length) return toast('This branch has no commits of its own');
    const at = commits.findIndex((c) => c.id === state.changes?.comparison.newSide);
    // Outside commit scope, Next starts at the oldest commit and Previous at the newest.
    let next = at + delta;
    if (at < 0) next = delta > 0 ? 0 : commits.length - 1;
    if (next < 0 || next >= commits.length) return toast(delta > 0 ? 'This is the last commit' : 'This is the first commit');
    await setScope('commit', commits[next].id);
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function scopeMenu(e) {
  const anchor = e.currentTarget.getBoundingClientRect();
  const choose = async (scope, commit) => {
    hidePopover();
    await setScope(scope, commit).catch((err) => toast(err.message, 'error'));
  };
  const baseInput = h('input', { class: 'input sm', placeholder: state.info?.defaultBase || 'main', value: state.base, 'aria-label': 'Base branch', spellcheck: 'false' });
  baseInput.addEventListener('keydown', async (ev) => {
    ev.stopPropagation();
    if (ev.key !== 'Enter') return;
    state.base = baseInput.value.trim();
    store.set('base', state.base);
    await choose('branch');
  });
  const item = (scope, title, desc) => h('button', { class: `menu-item${state.scope === scope ? ' on' : ''}`, role: 'menuitem', onclick: () => choose(scope) },
    h('span', { class: 'menu-check' }, state.scope === scope ? icon('check') : null), h('span', {}, h('b', {}, title), h('span', { class: 'muted small block' }, desc)));
  const commitItem = (c) => {
    const shown = state.scope === 'commit' && state.changes?.comparison.newSide === c.id;
    return h('button', { class: `menu-item${shown ? ' on' : ''}`, role: 'menuitem', title: c.id, onclick: () => choose('commit', c.id) },
      h('span', { class: 'menu-check' }, shown ? icon('check') : null),
      h('span', {}, h('b', {}, h('code', {}, c.short), ' ', c.subject), h('span', { class: 'muted small block' }, `${c.author}, ${timeAgo(c.time)}`)));
  };
  const gh = github();
  const prItem = (p) => {
    const own = p.number === gh.pr;
    const shown = p.number === viewedStackPR();
    const pick = () => { hidePopover(); return showStackPR(p.number).catch((err) => toast(err.message, 'error')); };
    return h('button', { class: `menu-item${shown ? ' on' : ''}`, role: 'menuitem', title: p.url, onclick: pick },
      h('span', { class: 'menu-check' }, shown ? icon('check') : null),
      h('span', {}, h('b', {}, h('code', {}, `#${p.number}`), ' ', p.title),
        h('span', { class: 'muted small block' }, `${p.headRefName} into ${p.baseRefName}${own ? ' · this branch' : ''}${p.isDraft ? ' · draft' : ''}`)));
  };
  const commits = await branchCommits().catch((err) => { toast(err.message, 'error'); return []; });
  popover(anchor, h('div', { class: 'menu', role: 'menu' },
    item('branch', 'Branch changes', 'Commits on this branch plus uncommitted work'),
    h('div', { class: 'menu-sub' }, h('span', { class: 'muted small' }, 'Base'), baseInput),
    item('uncommitted', 'Uncommitted', 'Work tree vs HEAD, including untracked files'),
    item('staged', 'Staged', 'What the next commit holds'),
    gh.stack.length > 1 ? [
      h('div', { class: 'menu-sep muted small' }, `Pull request stack (${gh.stack.length}), top first`),
      h('div', { class: 'menu-commits' }, [...gh.stack].reverse().map(prItem)),
    ] : null,
    h('div', { class: 'menu-sep muted small' }, commits.length ? `One commit (${commits.length} on this branch)` : 'No commits on this branch yet'),
    h('div', { class: 'menu-commits' }, commits.map(commitItem))));
}

/* ---------- review actions ---------- */

export async function runClaudeReview() {
  if (state.run.running) return toast('Claude is already working');
  try {
    await api('/api/review/claude', { method: 'POST', body: { ...compareParams() } });
    focusComposer();
  } catch (err) {
    toast(err.message, 'error');
  }
}

function submitReview() {
  const awaiting = state.review.threads.filter((t) => !t.resolved && t.comments.at(-1)?.author === 'you');
  let event = awaiting.length ? 'request_changes' : 'comment';
  const body = h('textarea', { class: 'input', rows: '4', placeholder: 'Leave a summary (optional for changes and approval)', 'aria-label': 'Review summary' });
  body.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter' && modKey(e)) { e.preventDefault(); submit().then((ok) => ok !== false && close()); }
  });
  const option = (id, title, desc, ic) => h('label', { class: `choice${event === id ? ' on' : ''}`, dataset: { id } },
    h('input', { type: 'radio', name: 'event', value: id, checked: event === id, onchange: () => { event = id; options.querySelectorAll('.choice').forEach((c) => c.classList.toggle('on', c.dataset.id === id)); } }),
    icon(ic), h('span', {}, h('b', {}, title), h('span', { class: 'muted small block' }, desc)));
  const options = h('div', { class: 'choices' },
    option('comment', 'Comment', 'Send the summary to Claude as a chat message. No edits.', 'comment'),
    option('request_changes', `Request changes${awaiting.length ? ` (${plural(awaiting.length, 'thread')})` : ''}`, 'Claude edits the code to address each open thread and replies in it.', 'edit'),
    option('approve', 'Approve', 'Approve, then commit and push the changes.', 'checkCircle'));
  const submit = async () => {
    try {
      await api('/api/review/submit', { method: 'POST', body: { event, body: body.value, ...compareParams() } });
      if (event === 'approve') setTimeout(openCommitDialog); // After this dialog closes.
      else focusComposer();
    } catch (err) {
      toast(err.message, 'error');
      return false;
    }
  };
  const close = modal({ title: 'Submit review', body: h('div', { class: 'stack' }, body, options), actions: [{ label: 'Cancel' }, { label: 'Submit review', primary: true, run: submit }] });
  body.focus();
}

async function viewedAndNext() {
  const tab = activeTab();
  const f = tab && changedFile(tab.path);
  if (!f) return;
  const nowViewed = !isViewed(f);
  if (!(await setViewed(f, nowViewed)) || !nowViewed) return;
  const files = state.changes.files;
  const i = files.indexOf(f);
  const next = [...files.slice(i + 1), ...files.slice(0, i)].find((x) => !isViewed(x));
  if (next) openDiff(next.path);
  else toast('All files viewed', 'ok');
}

/* ---------- status bar ---------- */

function renderStatus() {
  const bar = $('#statusbar');
  if (!bar || !state.info) return;
  const files = state.changes?.files || [];
  const tab = activeTab();
  bar.replaceChildren(...[
    h('span', { class: 'sb' }, icon('branch'), state.info.branch),
    h('span', { class: 'sb' }, `${files.length} changed · ${files.filter(isViewed).length} viewed`),
    h('button', { class: 'sb sb-link', title: `Show comments (${kbd('F2')} next)`, onclick: () => showSideTab('threads') }, icon('comment'), plural(openThreads().length, 'open comment')),
    h('span', { class: 'grow' }),
    state.caret ? h('span', { class: 'sb muted' }, `${state.caret.name} · ${kbd('Mod+B')} declaration · ${kbd('Alt+F7')} usages`) : null,
    tab ? h('span', { class: 'sb' }, tab.path) : null,
    h('span', { class: 'sb' }, state.info.indexReady ? `${(state.info.symbols || 0).toLocaleString()} symbols` : h('span', {}, h('span', { class: 'spinner sm' }), 'Indexing…')),
    h('span', { class: `sb${state.run.running ? ' busy' : ''}` }, icon('sparkle'), state.run.running ? 'Claude working' : 'Claude idle'),
    h('span', { class: 'sb conn' }),
  ].filter(Boolean));
}

['changes', 'review', 'run', 'active', 'caret', 'info'].forEach((e) => on(e, renderStatus));

/* ---------- keyboard ---------- */

function bindKeys() {
  let lastShift = 0;
  let shiftAlone = false;
  document.addEventListener('keydown', (e) => {
    shiftAlone = e.key === 'Shift' && !e.repeat;
    if (document.querySelector('.backdrop')) return;
    const typing = inTextInput();
    const mod = modKey(e);
    const key = e.key.toLowerCase();
    const run = (id) => { e.preventDefault(); commands.find((c) => c.id === id).run(); };
    if (mod && !e.shiftKey && key === 'p') return run('file');
    if (mod && e.shiftKey && key === 'o') return run('file');
    if (mod && !e.shiftKey && key === 'o') return run('symbol');
    if (mod && e.shiftKey && key === 'a') return run('search');
    if (mod && key === 'e') return run('recent');
    if (mod && e.key === 'F12') return run('structure');
    if ((mod && key === 'l') || (e.ctrlKey && key === 'g')) return run('line');
    if (mod && key === 'b' && !typing) return run('declaration');
    if (e.altKey && e.key === 'F7') return run('usages');
    if ((mod && e.key === '[') || (mod && e.altKey && e.key === 'ArrowLeft')) return run('back');
    if ((mod && e.key === ']') || (mod && e.altKey && e.key === 'ArrowRight')) return run('forward');
    if (e.key === 'F7') return run(e.shiftKey ? 'prev' : 'next');
    if (e.key === 'F2') return run(e.shiftKey ? 'prevComment' : 'nextComment');
    if (mod && key === 'i') return run('ask');
    if (mod && key === 'k') return run('chat');
    if (mod && e.shiftKey && e.key === 'Enter') return run('submit');
    if (e.altKey && e.code === 'Digit1') return run('sidebar');
    if (e.altKey && e.code === 'Digit2') return run('chatpanel');
    if (e.altKey && e.code === 'KeyV' && !typing) return run('viewed');
    if (e.altKey && !mod && e.code === 'BracketLeft' && !typing) return run('lowerPR');
    if (e.altKey && !mod && e.code === 'BracketRight' && !typing) return run('upperPR');
    if (!typing && e.key === '?') return run('help');
    if (!typing && e.key === 'Escape') { const b = $('#bottom'); if (!b.hidden) b.hidden = true; }
  });
  document.addEventListener('keyup', (e) => {
    if (e.key !== 'Shift' || !shiftAlone || inTextInput() || document.querySelector('.backdrop')) return;
    const now = Date.now();
    if (now - lastShift < DOUBLE_SHIFT_MS) {
      lastShift = 0;
      searchEverywhere();
    } else {
      lastShift = now;
    }
  });
  const meta = (e) => document.body.classList.toggle('mod-down', modKey(e));
  document.addEventListener('keydown', meta);
  document.addEventListener('keyup', meta);
  window.addEventListener('blur', () => document.body.classList.remove('mod-down'));
}

function showShortcuts() {
  closeOverlay();
  const extra = [['Drag line numbers', 'Comment on a range'], ['Shift+Click line number', 'Extend the new comment'], ['Mod+Click', 'Go to declaration'], ['Mod+Enter', 'Send a comment or reply'], ['Enter', 'Send a chat message'], ['@', 'Mention a file in chat']];
  modal({
    title: 'Keyboard shortcuts',
    width: 640,
    body: h('div', { class: 'shortcut-table' },
      commands.filter((c) => c.keys).map((c) => h('div', { class: 'sc-row' }, h('span', {}, c.label), h('span', {}, c.keys.split(' ').map((k) => h('kbd', {}, kbd(k)))))),
      extra.map(([k, label]) => h('div', { class: 'sc-row' }, h('span', {}, label), h('span', {}, h('kbd', {}, kbd(k)))))),
  });
}

/* ---------- theme and layout ---------- */

function applyTheme(theme) {
  if (theme === 'system') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.dataset.theme = theme;
}

function toggleTheme() {
  const dark = document.documentElement.dataset.theme === 'dark'
    || (!document.documentElement.dataset.theme && matchMedia('(prefers-color-scheme: dark)').matches);
  const next = dark ? 'light' : 'dark';
  store.set('theme', next);
  applyTheme(next);
}

function applyLayout() {
  document.body.style.setProperty('--side-w', `${store.get('sideW', 288)}px`);
  document.body.style.setProperty('--chat-w', `${store.get('chatW', 400)}px`);
}

function bindResizers() {
  document.querySelectorAll('.resizer').forEach((handle) => {
    handle.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const side = handle.dataset.resize === 'side';
      const cssVar = side ? '--side-w' : '--chat-w';
      const key = side ? 'sideW' : 'chatW';
      const startX = e.clientX;
      const start = parseInt(getComputedStyle(document.body).getPropertyValue(cssVar), 10);
      let width = start;
      document.body.classList.add('resizing');
      const move = (ev) => {
        const delta = side ? ev.clientX - startX : startX - ev.clientX;
        width = Math.max(200, Math.min(720, start + delta));
        document.body.style.setProperty(cssVar, `${width}px`);
      };
      const up = () => {
        store.set(key, width);
        document.body.classList.remove('resizing');
        window.removeEventListener('mousemove', move);
        window.removeEventListener('mouseup', up);
      };
      window.addEventListener('mousemove', move);
      window.addEventListener('mouseup', up);
    });
  });
}

boot();
