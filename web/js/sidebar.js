// Left tool window: changed files, the project tree, and all review threads.
import { state, on, isViewed, wasViewedBefore, threadsFor, changedFile, openThreads, newRef, setScope, github, shownPR, stackPR,
  viewedStackPR, showStackPR, stackPRFor,
} from './state.js';
import { $, h, icon, fuzzy, basename, plural, store, timeAgo, kbd } from './util.js';
import { toast } from './popups.js';
import { openDiff, openPath, openThread, activeTab } from './nav.js';
import { setViewed, avatar, commentBody } from './editor.js';

let tab = store.get('sideTab', 'changes');
let filter = '';
let threadFilter = 'open';
let currentCommentId = null;
let conversationOpen = false;
const expandedDirs = new Set(store.get('expandedDirs', []));
let projectTree = null;

export function mountSidebar() {
  const root = $('#sidebar');
  const tabs = h('div', { class: 'side-tabs', role: 'tablist' },
    sideTab('changes', 'Changes'), sideTab('project', 'Project'), sideTab('threads', 'Comments'));
  root.replaceChildren(tabs, h('div', { class: 'side-body', id: 'side-body' }));
  render();
}

function sideTab(id, label) {
  return h('button', {
    class: `side-tab${tab === id ? ' on' : ''}`, role: 'tab', id: `side-tab-${id}`, 'aria-selected': tab === id ? 'true' : 'false',
    onclick: () => showSideTab(id),
  }, label, h('span', { class: 'side-count', id: `count-${id}` }));
}

export function showSideTab(id) {
  tab = id;
  store.set('sideTab', id);
  document.querySelectorAll('.side-tab').forEach((b) => {
    const on_ = b.id === `side-tab-${id}`;
    b.classList.toggle('on', on_);
    b.setAttribute('aria-selected', on_ ? 'true' : 'false');
  });
  render();
}

on('changes', render);
on('review', render);
on('active', highlightActive);
on('files', () => { projectTree = null; if (tab === 'project') render(); });

function render() {
  const body = $('#side-body');
  if (!body) return;
  // A re-render replaces the filter input, so keep its focus and caret.
  const active = document.activeElement;
  const caret = active?.classList.contains('side-filter') ? active.selectionStart : null;
  updateCounts();
  if (tab === 'changes') body.replaceChildren(...changesView());
  else if (tab === 'project') body.replaceChildren(...projectView());
  else body.replaceChildren(...threadsView());
  highlightActive();
  if (caret != null) {
    const again = $('#side-body .side-filter');
    again?.focus();
    again?.setSelectionRange(caret, caret);
  }
}

function updateCounts() {
  const files = state.changes?.files || [];
  const open = state.review.threads.filter((t) => !t.resolved).length;
  const c = $('#count-changes');
  if (c) c.textContent = files.length || '';
  const t = $('#count-threads');
  if (t) t.textContent = open || '';
}

function highlightActive() {
  const path = activeTab()?.path;
  document.querySelectorAll('#side-body .node.file').forEach((el) => el.classList.toggle('active', el.dataset.path === path));
}

/* ---------- changes ---------- */

function changesView() {
  const files = state.changes?.files;
  if (!files) return [h('div', { class: 'muted pad' }, 'Loading…')];
  const viewed = files.filter(isViewed).length;
  const added = files.reduce((s, f) => s + f.added, 0);
  const deleted = files.reduce((s, f) => s + f.deleted, 0);
  const summary = h('div', { class: 'change-summary' },
    h('div', { class: 'summary-line' },
      h('span', {}, plural(files.length, 'file')),
      h('span', { class: 'diffstat' }, h('span', { class: 'add' }, `+${added}`), h('span', { class: 'del' }, `−${deleted}`)),
      h('span', { class: 'grow' }),
      h('span', { class: 'muted small', id: 'viewed-count' }, `${viewed}/${files.length} viewed`)),
    h('div', { class: 'progress', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': String(files.length), 'aria-valuenow': String(viewed) },
      h('div', { class: 'progress-fill', style: `width:${files.length ? (viewed / files.length) * 100 : 0}%` })));
  const input = filterInput('Filter changed files');
  if (!files.length) return [summary, h('div', { class: 'empty-side' }, icon('checkCircle'), h('p', {}, 'No changes in this scope.'))];
  const shown = filter ? files.filter((f) => fuzzy(filter, f.path)) : files;
  return [summary, input, h('div', { class: 'tree', role: 'tree' }, renderTree(buildTree(shown.map((f) => f.path)), 0, changeRow, true))];
}

function filterInput(placeholder) {
  const input = h('input', { class: 'side-filter', placeholder, value: filter, spellcheck: 'false', 'aria-label': placeholder });
  input.addEventListener('input', () => {
    filter = input.value;
    render();
  });
  input.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Escape') { filter = ''; render(); } });
  return h('div', { class: 'filter-wrap' }, icon('search'), input);
}

function changeRow(path, depth) {
  const f = changedFile(path);
  const threads = threadsFor(path).filter((t) => !t.resolved).length;
  const viewed = isViewed(f);
  return h('div', {
    class: `node file${viewed ? ' viewed' : ''}`, role: 'treeitem', dataset: { path }, style: `--depth:${depth}`, draggable: 'true',
    title: f.oldPath ? `${f.oldPath} → ${path}` : path,
    onclick: () => openDiff(path, { preview: true }),
    ondblclick: () => openDiff(path),
    ondragstart: (e) => e.dataTransfer.setData('text/x-lreview-path', path),
  },
  h('button', {
    class: `view-check${viewed ? ' on' : ''}${wasViewedBefore(f) ? ' stale' : ''}`, role: 'checkbox', 'aria-checked': viewed ? 'true' : 'false',
    title: wasViewedBefore(f) ? 'Changed since you viewed it' : viewed ? 'Viewed' : 'Mark as viewed', 'aria-label': `Viewed ${basename(path)}`,
    onclick: (e) => { e.stopPropagation(); setViewed(f, !viewed); },
  }, icon('check')),
  h('span', { class: `st st-${f.status}`, title: f.untracked ? 'Untracked' : '' }, f.untracked ? 'U' : f.status),
  h('span', { class: 'node-name' }, basename(path)),
  threads ? h('span', { class: 'thread-count', title: `${threads} open thread${threads > 1 ? 's' : ''}` }, icon('comment'), threads) : null,
  h('span', { class: 'node-stat' }, f.binary ? 'bin' : [f.added ? h('span', { class: 'add' }, `+${f.added}`) : null, f.deleted ? h('span', { class: 'del' }, `−${f.deleted}`) : null]));
}

/* ---------- shared tree ---------- */

function buildTree(paths) {
  const root = { dirs: new Map(), files: [] };
  for (const p of paths) {
    const parts = p.split('/');
    let node = root;
    for (const dir of parts.slice(0, -1)) {
      if (!node.dirs.has(dir)) node.dirs.set(dir, { dirs: new Map(), files: [] });
      node = node.dirs.get(dir);
    }
    node.files.push(p);
  }
  return root;
}

// renderTree draws directories first. With compress, single-child chains collapse like "src/main/java".
function renderTree(node, depth, fileRow, compress, prefix = '') {
  const out = [];
  const dirs = [...node.dirs.entries()].sort(([a], [b]) => a.localeCompare(b));
  for (let [name, child] of dirs) {
    let full = prefix ? `${prefix}/${name}` : name;
    while (compress && child.files.length === 0 && child.dirs.size === 1) {
      const [[sub, grand]] = child.dirs.entries();
      name += `/${sub}`;
      full += `/${sub}`;
      child = grand;
    }
    const open = compress || expandedDirs.has(full);
    out.push(h('div', {
      class: 'node dir', role: 'treeitem', 'aria-expanded': open ? 'true' : 'false', style: `--depth:${depth}`, title: full,
      onclick: () => {
        if (compress) return;
        if (expandedDirs.has(full)) expandedDirs.delete(full); else expandedDirs.add(full);
        store.set('expandedDirs', [...expandedDirs]);
        render();
      },
    }, compress ? null : icon(open ? 'chevronDown' : 'chevronRight', 'twisty'), icon('folder', 'folder'), h('span', { class: 'node-name' }, name)));
    if (open) out.push(...renderTree(child, depth + 1, fileRow, compress, full));
  }
  for (const p of node.files.sort((a, b) => basename(a).localeCompare(basename(b)))) out.push(fileRow(p, depth));
  return out;
}

/* ---------- project ---------- */

function projectView() {
  if (!state.files.length) return [h('div', { class: 'muted pad' }, 'Loading files…')];
  projectTree ||= buildTree(state.files);
  const head = h('div', { class: 'project-head' },
    h('b', {}, state.info?.repo || ''), h('span', { class: 'muted small' }, `${state.files.length} files`), h('span', { class: 'grow' }),
    h('button', { class: 'icon-btn sm', title: 'Reveal the open file', 'aria-label': 'Reveal the open file', onclick: revealActive }, icon('eye')),
    h('button', { class: 'icon-btn sm', title: 'Collapse all', 'aria-label': 'Collapse all', onclick: () => { expandedDirs.clear(); store.set('expandedDirs', []); render(); } }, icon('list')));
  return [head, h('div', { class: 'tree', role: 'tree' }, renderTree(projectTree, 0, projectRow, false))];
}

function projectRow(path, depth) {
  const f = changedFile(path);
  return h('div', {
    class: 'node file', role: 'treeitem', dataset: { path }, style: `--depth:${depth}`, draggable: 'true', title: path,
    onclick: () => openPath(path, 0, { preview: true }),
    ondblclick: () => openPath(path),
    ondragstart: (e) => e.dataTransfer.setData('text/x-lreview-path', path),
  }, h('span', { class: 'twisty-space' }), icon('file', f ? `st-${f.status}` : ''), h('span', { class: `node-name${f ? ` st-${f.status}` : ''}` }, basename(path)));
}

export function revealActive() {
  const path = activeTab()?.path;
  if (!path) return;
  const parts = path.split('/');
  for (let i = 1; i < parts.length; i++) expandedDirs.add(parts.slice(0, i).join('/'));
  store.set('expandedDirs', [...expandedDirs]);
  if (tab !== 'project') showSideTab('project'); else render();
  document.querySelector(`#side-body .node.file[data-path="${CSS.escape(path)}"]`)?.scrollIntoView({ block: 'center' });
}

/* ---------- comments ---------- */

// stackPosition counts from the top of the stack to the thread's PR. github().stack runs bottom to top. Threads off the stack come last.
function stackPosition(t) {
  const stack = github().stack;
  const fromBottom = stack.findIndex((p) => p.number === stackPRFor(t));
  return fromBottom < 0 ? stack.length : stack.length - 1 - fromBottom;
}
const inFileOrder = (threads) => threads.sort((a, b) => stackPosition(a) - stackPosition(b) || a.path.localeCompare(b.path) || a.endLine - b.endLine);

// stepComment opens the next (dir 1) or previous (dir -1) open comment in stack, file and line order. It wraps.
export function stepComment(dir) {
  const open = inFileOrder(openThreads());
  if (!open.length) return toast('No open comments');
  const at = open.findIndex((t) => t.id === currentCommentId);
  if (at >= 0) return showComment(open[(at + dir + open.length) % open.length]);
  // With no current comment, start in the PR in view.
  const inView = open.filter((t) => stackPRFor(t) === viewedStackPR());
  showComment((inView.length ? inView : open).at(dir > 0 ? 0 : -1));
}

// scopeFor is the scope that shows the thread, or null when the current scope does.
// A GitHub thread shows in its PR: the branch for the branch's own PR, the PR scope for another PR of the stack.
// A local new-side thread shows in the version it is on: its commit, or the branch.
function scopeFor(t) {
  if (t.github) {
    const ownPR = t.github.pr === github().pr;
    // The own PR's threads follow the work tree, which every scope shows except a pinned commit or PR.
    const shown = ownPR ? !newRef() : state.scope === 'pr' && state.scopePR === t.github.pr;
    if (shown) return null;
    return ownPR ? ['branch'] : ['pr', t.github.pr];
  }
  const version = t.side === 'new' ? t.ref || '' : newRef();
  if (version === newRef()) return null;
  return version ? ['commit', version] : ['branch'];
}

async function showComment(thread) {
  const scope = scopeFor(thread);
  if (scope) {
    try {
      await setScope(...scope);
    } catch (err) {
      return toast(err.message, 'error');
    }
  }
  currentCommentId = thread.id;
  openThread(thread);
  if (tab === 'threads') render();
}

function commentNav() {
  const open = inFileOrder(openThreads());
  const at = open.findIndex((t) => t.id === currentCommentId);
  const position = !open.length ? 'No open comments' : at < 0 ? plural(open.length, 'open comment') : `${at + 1} of ${open.length} open`;
  const step = (dir, label, keys) => h('button', {
    class: 'icon-btn sm', title: `${label} (${kbd(keys)})`, 'aria-label': label, disabled: !open.length, onclick: () => stepComment(dir),
  }, icon(dir > 0 ? 'chevronDown' : 'chevronUp'));
  return h('div', { class: 'comment-nav' }, h('span', { class: 'muted small', id: 'comment-position' }, position), h('span', { class: 'grow' }),
    step(-1, 'Previous comment', 'Shift+F2'), step(1, 'Next comment', 'F2'));
}

function threadsView() {
  const all = state.review.threads;
  const shown = inFileOrder(all.filter((t) => (threadFilter === 'open' ? !t.resolved : threadFilter === 'resolved' ? t.resolved : true)));
  const seg = h('div', { class: 'segmented small full' }, [['open', 'Open'], ['resolved', 'Resolved'], ['all', 'All']].map(([id, label]) => h('button', {
    class: threadFilter === id ? 'on' : '', onclick: () => { threadFilter = id; render(); },
  }, label)));
  if (!shown.length) {
    return [commentNav(), conversationView(), seg, h('div', { class: 'empty-side' }, icon('comment'), h('p', {}, all.length ? 'Nothing here.' : 'No threads yet. Drag across line numbers in a diff to comment.'))];
  }
  return [commentNav(), conversationView(), seg, ...threadList(shown)].filter(Boolean);
}

// threadList groups threads by file. In a stack it first groups them by PR, under a PR heading.
function threadList(threads) {
  const byFile = (inPR) => [...Map.groupBy(inPR, (t) => t.path)].map(([path, inPath]) => threadGroup(path, inPath));
  if (github().stack.length < 2) return byFile(threads);
  const byPR = Map.groupBy(threads, stackPRFor);
  return [...byPR].flatMap(([pr, inPR]) => [prGroupHead(pr, inPR.length), ...byFile(inPR)]);
}

// prGroupHead heads the comments of one PR of the stack. A click shows that PR's changes.
function prGroupHead(number, count) {
  const pr = stackPR(number);
  const on = number === viewedStackPR();
  return h('button', {
    class: `pr-group-head${on ? ' on' : ''}`, title: pr ? `${pr.title}\nShow the changes of #${number}` : `#${number}`,
    onclick: () => showStackPR(number).catch((err) => toast(err.message, 'error')),
  },
  number === github().pr ? icon('branch') : null,
  h('code', {}, `#${number}`), h('span', { class: 'pr-group-title' }, pr?.title || ''), h('span', { class: 'grow' }), h('span', { class: 'muted small' }, count));
}

function threadGroup(path, threads) {
  return h('div', { class: 'thread-group' },
    h('div', { class: 'thread-group-head', title: path }, icon('file'), h('b', {}, basename(path)), h('span', { class: 'muted small' }, threads.length)),
    threads.map((t) => {
      const first = t.comments[0];
      const last = t.comments[t.comments.length - 1];
      return h('button', { class: `thread-item${t.resolved ? ' resolved' : ''}${t.id === currentCommentId ? ' current' : ''}`, onclick: () => showComment(t) },
        h('div', { class: 'ti-head' },
          avatar(first, 'xs'),
          h('span', { class: 'ti-line' }, `L${t.startLine}${t.endLine > t.startLine ? `–${t.endLine}` : ''}`),
          t.github ? h('span', { class: 'pill github', title: `On GitHub pull request #${t.github.pr}` }, `#${t.github.pr}`) : null,
          t.side === 'new' && t.ref && !t.github ? h('span', { class: 'pill', title: `On commit ${t.ref}` }, t.ref.slice(0, 7)) : null,
          t.outdated ? h('span', { class: 'pill warn' }, 'Outdated') : null,
          !t.resolved && last?.author === 'claude' ? h('span', { class: 'pill claude' }, 'Replied') : null,
          h('span', { class: 'grow' }),
          h('span', { class: 'muted small' }, timeAgo(last?.createdAt || t.createdAt))),
        h('div', { class: 'ti-text' }, (first?.body || '').replace(/[`*_#>]/g, '').slice(0, 140)),
        t.comments.length > 1 ? h('div', { class: 'muted small' }, `${t.comments.length} comments`) : null);
    }));
}

// conversationView lists the top-level comments and reviews of the PR in view. They have no line, so they sit here.
function conversationView() {
  const pr = stackPR(shownPR());
  if (!pr?.conversation?.length) return null;
  return h('details', { class: 'conversation', open: conversationOpen, ontoggle: (e) => { conversationOpen = e.target.open; } },
    h('summary', {}, icon('comment'), h('b', {}, `Conversation on #${pr.number}`), h('span', { class: 'muted small' }, pr.conversation.length)),
    h('div', { class: 'comments' }, pr.conversation.map(commentBody)));
}
