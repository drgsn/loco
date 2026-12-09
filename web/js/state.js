// App state and a tiny event bus. Views subscribe to the events they render.
import { api, qs, store } from './util.js';

export const state = {
  info: null,
  scope: store.get('scope', 'branch'),
  base: store.get('base', ''),
  scopeCommit: store.get('scopeCommit', ''), // commit id while scope is 'commit'
  scopePR: store.get('scopePR', 0), // pull request number while scope is 'pr'
  changes: null, // { comparison, files }
  review: { threads: [], viewed: {}, chat: [] },
  files: [],
  fileSet: new Set(),
  run: { running: false },
  commit: { running: false },
  tabs: [],
  activeKey: null,
  recent: store.get('recent', []),
  diffMode: store.get('diffMode', 'unified'),
  wrap: store.get('wrap', false),
  caret: null, // identifier the user clicked last: { name, path, line }
};

const listeners = {};
export const on = (event, fn) => (listeners[event] ||= []).push(fn);
export const emit = (event, data) => (listeners[event] || []).forEach((fn) => fn(data));

export const compareParams = () => ({
  scope: state.scope,
  base: state.base,
  commit: state.scope === 'commit' ? state.scopeCommit : '',
  pr: state.scope === 'pr' ? state.scopePR : undefined,
});

// setScope shows another comparison. target is the commit id for scope 'commit' and the PR number for scope 'pr'.
export async function setScope(scope, target = '') {
  const prev = currentScope();
  const next = { scope, scopeCommit: scope === 'commit' ? target : '', scopePR: scope === 'pr' ? target : 0 };
  saveScope(next);
  try {
    await loadChanges();
  } catch (err) {
    const userPickedAnother = JSON.stringify(currentScope()) !== JSON.stringify(next);
    if (!userPickedAnother) saveScope(prev);
    throw err;
  }
  emit('worktree');
}

const currentScope = () => ({ scope: state.scope, scopeCommit: state.scopeCommit, scopePR: state.scopePR });

function saveScope({ scope, scopeCommit, scopePR }) {
  Object.assign(state, { scope, scopeCommit, scopePR });
  store.set('scope', scope);
  store.set('scopeCommit', scopeCommit);
  store.set('scopePR', scopePR);
}

// loadChanges drops an answer for a scope the user left while it was in flight.
export async function loadChanges() {
  const params = qs(compareParams());
  const changes = await api(`/api/changes?${params}`);
  if (params !== qs(compareParams())) return;
  state.changes = changes;
  emit('changes');
}

export async function loadReview() {
  applyReview(await api('/api/review'));
}

// applyReview shows a review snapshot unless a newer one of the same branch is already shown.
// A GET response and an event-stream snapshot can arrive out of order.
export function applyReview(review) {
  const shown = state.review;
  if (shown?.branch === review.branch && shown.version > review.version) return;
  state.review = review;
  emit('review');
}

let markFilesLoaded;
// filesLoaded settles after the first file list request ends, so early searches do not come back empty.
// It also settles when that request fails, so nothing waits forever.
export const filesLoaded = new Promise((resolve) => { markFilesLoaded = resolve; });
export let filesLoadDone = false;

export async function loadFiles() {
  try {
    const { files } = await api('/api/tree');
    state.files = files;
    state.fileSet = new Set(files);
    emit('files');
  } finally {
    filesLoadDone = true;
    markFilesLoaded();
  }
}

export const changedFile = (path) => state.changes?.files.find((f) => f.path === path);
export const oldRef = () => state.changes?.comparison.oldRef || '';
// newRef is the commit the new side shows, or "" when it shows the work tree or the index.
export const newRef = () => (['commit', 'pr'].includes(state.changes?.comparison.scope) ? state.changes.comparison.newSide : '');
export const isViewed = (f) => !!f && state.review.viewed[f.path] === f.hash;
export const wasViewedBefore = (f) => !!f && !!state.review.viewed[f.path] && state.review.viewed[f.path] !== f.hash;
// The GitHub mirror: the branch's PR number (0 when none), its stack bottom to top, and the last sync error.
export function github() {
  const g = state.review.github || {};
  return { synced: !!state.review.github, pr: g.pr || 0, base: g.base || '', stack: g.stack || [], error: g.error || '' };
}
// shownPR is the PR the view belongs to: the scoped stack PR, else the branch's own PR.
export const shownPR = () => (state.scope === 'pr' ? state.scopePR : github().pr);
export const stackPR = (number) => github().stack?.find((p) => p.number === number);
// viewedStackPR is the stack PR whose own changes the view shows, or 0 when the view shows something else.
// The branch's PR is the branch scope against the PR base. Another PR is the PR scope.
export function viewedStackPR() {
  if (state.scope === 'pr') return state.scopePR;
  return state.scope === 'branch' && !state.base ? github().pr : 0;
}
// showStackPR shows the own changes of one PR of the stack.
export async function showStackPR(number) {
  if (number !== github().pr) return setScope('pr', number);
  state.base = '';
  store.set('base', '');
  return setScope('branch');
}
// stackPRFor is the PR a thread belongs to: its GitHub PR, else the branch's own PR.
export const stackPRFor = (t) => t.github?.pr || github().pr;
// A thread from another PR of the stack belongs to that PR's view only.
const inShownPR = (t) => !t.github || t.github.pr === shownPR();
export const threadsFor = (path) => state.review.threads.filter((t) => t.path === path && inShownPR(t));
export const openThreads = () => state.review.threads.filter((t) => !t.resolved);

// resolvePath maps a path Claude wrote (maybe partial, maybe absolute) to a repo file.
export function resolvePath(p) {
  if (!p) return null;
  const root = state.info?.root;
  if (root && p.startsWith(`${root}/`)) p = p.slice(root.length + 1);
  if (state.fileSet.has(p)) return p;
  const suffix = `/${p}`;
  const hits = state.files.filter((f) => f.endsWith(suffix));
  return hits.length === 1 ? hits[0] : null;
}

export function rememberRecent(path) {
  state.recent = [path, ...state.recent.filter((p) => p !== path)].slice(0, 30);
  store.set('recent', state.recent);
}
