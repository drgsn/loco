// The editor area: diff and file views, inline review threads, and code navigation gestures.
import { state, on, emit, changedFile, compareParams, oldRef, newRef, threadsFor, isViewed, wasViewedBefore, loadReview } from './state.js';
import { $, $$, h, icon, api, qs, basename, dirname, ltr, plural, timeAgo, modKey, kbd, parseCodeHref, store } from './util.js';
import { toast, popover, hidePopover, hidePopoverSoon } from './popups.js';
import { goToDeclaration, findUsages, openDiff, openPath, navigate, activeTab, openCodeLink, symbolBadge, openThread } from './nav.js';
import { addContext, focusComposer, startChat } from './chat.js';

const cache = new Map(); // tab key -> loaded data
const drafts = new Map(); // draft key -> unsent text
const openReplies = new Set();
const editing = new Set();
const shownResolved = new Set();
const openOutdated = new Set(); // paths whose outdated-thread group is open
const hoverCache = new Map();
const GAP_STEP = 20;
const HOVER_DELAY = 650;

let current = null; // { tab, data, outline }

export const currentOutline = () => current?.outline || [];

export function currentLine() {
  const scroller = $('#editor .scroller');
  if (!scroller) return 0;
  const top = scroller.getBoundingClientRect().top;
  const row = $$('.r', scroller).find((r) => r.getBoundingClientRect().bottom > top + 2);
  return +(row?.dataset.n || row?.dataset.o || row?.dataset.ln || 0);
}

async function load(tab) {
  if (cache.has(tab.key)) return cache.get(tab.key);
  let data;
  if (tab.kind === 'diff') {
    // After a scope switch, an open diff tab can name a file that this scope does not change.
    if (state.changes && !changedFile(tab.path)) throw new Error(`${basename(tab.path)} has no changes in this scope.`);
    data = await api(`/api/diff?${qs({ ...compareParams(), path: tab.path })}`);
  } else {
    data = await api(`/api/file?${qs({ path: tab.path, ref: tab.ref })}`);
    // In commit scope the diff is not about the work-tree file, so its markers would point at wrong lines.
    const f = !tab.ref && !newRef() && changedFile(tab.path);
    if (f) data.markers = changeMarkers(await api(`/api/diff?${qs({ ...compareParams(), path: tab.path })}`).catch(() => null));
  }
  cache.set(tab.key, data);
  return data;
}

// showTab renders a tab and then reveals loc.line or loc.threadId.
export async function showTab(tab, loc = {}) {
  const editor = $('#editor');
  // A re-render of the same tab keeps open menus. File changes re-render often.
  if (tab?.key !== current?.tab.key) hidePopover();
  if (!tab) {
    current = null;
    editor.replaceChildren(emptyEditor());
    emit('editor');
    return;
  }
  let data;
  try {
    data = await load(tab);
  } catch (err) {
    if (state.activeKey === tab.key) showLoadError(err);
    return;
  }
  if (state.activeKey !== tab.key) return;
  tab.expanded ||= new Set();
  current = { tab, data, outline: data.outline || [] };
  render();
  reveal(loc);
  emit('editor');
}

function emptyEditor() {
  const changes = state.changes?.files || [];
  return h('div', { class: 'editor-empty' },
    h('div', { class: 'hero-mark' }, icon('diff')),
    h('h1', {}, changes.length ? 'Pick a file to review' : 'No local changes'),
    h('p', { class: 'muted' }, changes.length
      ? `${changes.length} changed files. Open the first one, or search for anything.`
      : 'Nothing differs in this scope. Try another scope in the top bar.'),
    changes.length ? h('button', { class: 'btn primary', onclick: () => openDiff(changes[0].path) }, 'Start reviewing') : null,
    h('div', { class: 'shortcut-grid' },
      [['Shift Shift', 'Search everywhere'], ['Mod+P', 'Go to file'], ['Mod+O', 'Go to symbol'], ['Mod+Click', 'Go to declaration'], ['Alt+F7', 'Find usages'], ['Mod+[', 'Back'], ['F7', 'Next change'], ['?', 'All shortcuts']]
        .map(([k, label]) => h('div', { class: 'sc' }, h('kbd', {}, kbd(k)), h('span', {}, label)))));
}

export function refreshCurrent({ reload = false } = {}) {
  if (!current) return;
  const scroller = $('#editor .scroller');
  const top = scroller?.scrollTop || 0;
  const left = scroller?.scrollLeft || 0;
  if (reload) cache.delete(current.tab.key);
  const tab = current.tab;
  load(tab).then((data) => {
    if (state.activeKey !== tab.key) return;
    current = { tab, data, outline: data.outline || [] };
    render();
    const s = $('#editor .scroller');
    if (s) { s.scrollTop = top; s.scrollLeft = left; }
  }).catch((err) => {
    if (state.activeKey === tab.key) showLoadError(err);
  });
}

function showLoadError(err) {
  current = null;
  $('#editor').replaceChildren(h('div', { class: 'editor-empty' }, h('div', { class: 'error' }, err.message)));
}

on('worktree', () => {
  cache.clear();
  hoverCache.clear();
  refreshCurrent({ reload: true });
});
on('review', () => refreshCurrent());
on('changes', () => {
  if (!current) showTab(null);
});

function render() {
  const { tab, data } = current;
  const focusKey = document.activeElement?.dataset?.draft;
  const caretPos = document.activeElement?.selectionStart;
  const view = h('div', { class: `code-view ${tab.kind === 'diff' ? state.diffMode : 'file'}${state.wrap || (tab.kind === 'diff' && state.diffMode === 'split') ? ' wrap' : ''}` });
  const banner = outdatedBanner(tab);
  if (data.binary) view.append(h('div', { class: 'notice' }, 'Binary file. Nothing to show.'));
  else if (data.tooLarge) view.append(h('div', { class: 'notice' }, 'File is larger than 2 MB. Open it in your editor.'));
  else if (tab.kind === 'diff') renderDiff(view, data, tab);
  else renderFile(view, data, tab);
  const scroller = h('div', { class: 'scroller', tabindex: '-1' }, banner, view);
  $('#editor').replaceChildren(editorHeader(tab, data), scroller);
  bindView(scroller);
  if (focusKey) {
    const el = $(`[data-draft="${CSS.escape(focusKey)}"]`);
    if (el) { el.focus(); if (caretPos != null) el.setSelectionRange(caretPos, caretPos); }
  }
  updateBreadcrumb();
}

function editorHeader(tab, data) {
  const f = changedFile(tab.path);
  const dir = dirname(tab.path);
  const crumbs = h('div', { class: 'crumbs', title: tab.path },
    dir ? h('span', { class: 'crumb-dir' }, ltr(`${dir}/`)) : null,
    h('span', { class: 'leaf' }, basename(tab.path)),
    h('span', { class: 'crumb-symbol', id: 'crumb-symbol' }));
  const tools = [];
  if (tab.kind === 'diff') {
    tools.push(h('span', { class: `status-pill st-${data.status}` }, statusName(data)));
    tools.push(h('span', { class: 'diffstat' }, h('span', { class: 'add' }, `+${data.added}`), h('span', { class: 'del' }, `−${data.deleted}`)));
    tools.push(segmented([['unified', 'Unified', 'unified'], ['split', 'Split', 'split']], state.diffMode, setDiffMode));
  }
  if (tab.ref) tools.push(h('span', { class: 'status-pill' }, `Base ${tab.ref.slice(0, 8)}`));
  tools.push(toolButton('wrap', 'Soft-wrap lines', toggleWrap, state.wrap));
  if (tab.kind === 'diff' && data.status !== 'D') tools.push(toolButton('open', 'Open the whole file', () => openPath(tab.path, currentLine())));
  if (tab.kind === 'file' && f && !tab.ref) tools.push(toolButton('diff', 'Show the diff', () => openDiff(tab.path, { line: currentLine() })));
  tools.push(toolButton('claude', tab.kind === 'diff' ? 'Add this diff to the chat' : 'Add this file to the chat', () => {
    addContext({ kind: tab.kind === 'diff' ? 'diff' : 'file', path: tab.path });
    focusComposer();
  }));
  if (tab.kind === 'diff') {
    const viewed = isViewed(f);
    tools.push(h('label', { class: `viewed-toggle${viewed ? ' on' : ''}${wasViewedBefore(f) ? ' stale' : ''}`, title: wasViewedBefore(f) ? 'Changed since you viewed it' : 'Mark as viewed' },
      h('input', { type: 'checkbox', checked: viewed, onchange: (e) => setViewed(f, e.target.checked) }), 'Viewed'));
  }
  return h('div', { class: 'editor-head' }, crumbs, h('div', { class: 'editor-tools' }, tools));
}

export function setDiffMode(mode) {
  state.diffMode = mode;
  store.set('diffMode', mode);
  refreshCurrent();
}

export function toggleWrap() {
  state.wrap = !state.wrap;
  store.set('wrap', state.wrap);
  refreshCurrent();
}

function statusName(f) {
  if (f.untracked) return 'Untracked';
  return { A: 'Added', D: 'Deleted', R: 'Renamed', M: 'Modified' }[f.status] || f.status;
}

function segmented(options, value, onChange) {
  return h('div', { class: 'segmented', role: 'group' }, options.map(([id, label, ic]) => h('button', {
    class: id === value ? 'on' : '', 'aria-pressed': id === value ? 'true' : 'false', title: label, onclick: () => onChange(id),
  }, icon(ic), h('span', {}, label))));
}

function toolButton(ic, title, onclick, pressed) {
  return h('button', { class: `icon-btn${pressed ? ' on' : ''}`, title, 'aria-label': title, onclick }, icon(ic));
}

// setViewed returns true when the server saved the change.
export async function setViewed(f, viewed) {
  if (!f) return false;
  try {
    await api('/api/viewed', { method: 'POST', body: { path: f.path, hash: f.hash, viewed } });
    return true;
  } catch (err) {
    toast(err.message, 'error');
    return false;
  }
}

/* ---------- diff rows ---------- */

// buildRows interleaves diff lines with hidden-context gaps and expanded context lines.
function buildRows(lines, newLineCount, expanded) {
  const rows = [];
  let o = 1;
  let n = 1;
  const fillGap = (nEnd) => {
    while (n < nEnd) {
      if (expanded.has(n)) {
        rows.push({ k: ' ', o, n });
        o++; n++;
        continue;
      }
      const start = { o, n };
      while (n < nEnd && !expanded.has(n)) { o++; n++; }
      rows.push({ gap: true, o: start.o, n: start.n, count: n - start.n });
    }
  };
  for (const l of lines) {
    fillGap(l.k === '-' ? n + (l.o - o) : l.n);
    rows.push(l);
    if (l.k !== '+') o = l.o + 1;
    if (l.k !== '-') n = l.n + 1;
  }
  fillGap(newLineCount + 1);
  return rows;
}

function threadLineKey(t) {
  return `${t.side === 'old' ? 'o' : 'n'}${t.endLine}`;
}

function renderDiff(view, data, tab) {
  const threads = inlineThreads(tab);
  for (const t of threads) if (t.side === 'new') for (let n = t.startLine; n <= t.endLine; n++) tab.expanded.add(n);
  const rows = buildRows(data.lines, data.newLines.length, tab.expanded);
  const commented = commentedLines(threads);
  const html = state.diffMode === 'split' ? splitHTML(rows, data, commented) : unifiedHTML(rows, data, commented);
  view.innerHTML = html;
  placeThreads(view, threads, tab);
}

function rowClass(base, o, n, commented) {
  return `${base}${(n && commented.has(`n${n}`)) || (o && commented.has(`o${o}`)) ? ' commented' : ''}`;
}

// Code rows, as strings for speed:
//   .r row. data-n = new line, data-o = old line, data-ln = line in a file view.
//   Split rows set data-o only on removed lines, because only those take old-side comments.
//   .g gutter (.go old, .gn new). .c code (.cl / .cr = left / right half of a split row).
//   Row and cell kinds: add, del. File views mark lines add, mod, del. The server escapes and highlights code HTML.
function unifiedHTML(rows, data, commented) {
  let out = '';
  for (const r of rows) {
    if (r.gap) { out += gapHTML(r); continue; }
    const kind = r.k === '+' ? 'add' : r.k === '-' ? 'del' : 'ctx';
    const code = r.k === '-' ? data.oldLines[r.o - 1] : data.newLines[r.n - 1];
    out += `<div class="${rowClass(`r ${kind}`, r.k === '-' ? r.o : 0, r.k === '-' ? 0 : r.n, commented)}" data-o="${r.o || ''}" data-n="${r.n || ''}"><span class="g go">${r.o || ''}</span><span class="g gn">${r.n || ''}</span><span class="mk">${r.k === ' ' ? '' : r.k}</span><span class="c">${code ?? ''}</span></div>`;
  }
  return out;
}

function splitHTML(rows, data, commented) {
  let out = '';
  let i = 0;
  while (i < rows.length) {
    const r = rows[i];
    if (r.gap) { out += gapHTML(r); i++; continue; }
    if (r.k === ' ') {
      out += splitRow(r.o, data.oldLines[r.o - 1], 'ctx', r.n, data.newLines[r.n - 1], 'ctx', commented);
      i++;
      continue;
    }
    const dels = [];
    const adds = [];
    while (i < rows.length && rows[i].k === '-') dels.push(rows[i++]);
    while (i < rows.length && rows[i].k === '+') adds.push(rows[i++]);
    for (let j = 0; j < Math.max(dels.length, adds.length); j++) {
      const d = dels[j];
      const a = adds[j];
      out += splitRow(d?.o, d ? data.oldLines[d.o - 1] : null, d ? 'del' : 'empty', a?.n, a ? data.newLines[a.n - 1] : null, a ? 'add' : 'empty', commented, !!d);
    }
  }
  return out;
}

function splitRow(o, oldCode, oldKind, n, newCode, newKind, commented, oldIsChange = false) {
  // Context rows comment on the new side; only removed lines take old-side comments.
  const dataO = oldIsChange ? o : '';
  return `<div class="${rowClass('r s', oldIsChange ? o : 0, n, commented)}" data-o="${dataO || ''}" data-n="${n || ''}"><span class="g go ${oldKind}">${o || ''}</span><span class="c cl ${oldKind}">${oldCode ?? ''}</span><span class="g gn ${newKind}">${n || ''}</span><span class="c cr ${newKind}">${newCode ?? ''}</span></div>`;
}

function gapHTML(r) {
  const big = r.count > GAP_STEP * 2;
  return `<div class="gap" data-n="${r.n}" data-count="${r.count}"><span class="gap-actions">${big ? `<button class="gap-btn" data-dir="up" title="Show ${GAP_STEP} more lines">↑</button><button class="gap-btn" data-dir="down" title="Show ${GAP_STEP} more lines">↓</button>` : ''}<button class="gap-btn" data-dir="all" title="Show all hidden lines">⋯</button></span><span class="gap-label">${plural(r.count, 'unchanged line')}</span></div>`;
}

function expandGap(tab, gap, dir) {
  const start = +gap.dataset.n;
  const count = +gap.dataset.count;
  let from = start;
  let to = start + count - 1;
  if (dir === 'up') from = Math.max(start, to - GAP_STEP + 1); // lines just above the next hunk
  if (dir === 'down') to = Math.min(to, start + GAP_STEP - 1); // lines just below the previous hunk
  for (let n = from; n <= to; n++) tab.expanded.add(n);
  render();
}

/* ---------- file rows ---------- */

// changeMarkers turns a diff into IntelliJ-style gutter marks for the file view.
function changeMarkers(diff) {
  const marks = new Map();
  if (!diff) return marks;
  let pendingDeletes = 0;
  let lastNew = 0;
  for (const l of diff.lines) {
    if (l.k === '-') { pendingDeletes++; continue; }
    if (l.k === '+') {
      marks.set(l.n, pendingDeletes > 0 ? 'mod' : 'add');
      if (pendingDeletes > 0) pendingDeletes--;
      lastNew = l.n;
      continue;
    }
    if (pendingDeletes > 0 && !marks.has(lastNew || 1)) marks.set(Math.max(lastNew, 1), 'delmark');
    pendingDeletes = 0;
    lastNew = l.n;
  }
  if (pendingDeletes > 0) marks.set(Math.max(lastNew, 1), 'delmark');
  return marks;
}

function renderFile(view, data, tab) {
  const threads = tab.ref ? [] : inlineThreads(tab);
  const commented = commentedLines(threads);
  const marks = data.markers || new Map();
  let out = '';
  data.lines.forEach((code, i) => {
    const n = i + 1;
    out += `<div class="${rowClass('r', 0, tab.ref ? 0 : n, commented)}" data-n="${tab.ref ? '' : n}" data-ln="${n}"><span class="g gn">${n}</span><span class="chg ${marks.get(n) || ''}"></span><span class="c">${code}</span></div>`;
  });
  view.innerHTML = out;
  placeThreads(view, threads, tab);
}

/* ---------- threads ---------- */

// sideRef is the version that one side of the tab shows. "" is the work tree.
// A file tab always shows the work tree. A diff tab shows the commit in commit scope.
function sideRef(side, tab) {
  if (side === 'old') return oldRef();
  if (side === 'base') return tab.ref;
  return tab.kind === 'diff' ? newRef() : '';
}

// A file tab has no old side, so old-side threads do not belong to it.
const tabHasSide = (t, tab) => t.side === 'new' || tab.kind === 'diff';
const onShownVersion = (t, tab) => (t.ref || '') === sideRef(t.side, tab);

function inlineThreads(tab) {
  return threadsFor(tab.path).filter((t) => !t.outdated && tabHasSide(t, tab) && onShownVersion(t, tab));
}

function commentedLines(threads) {
  const set = new Set();
  for (const t of threads) {
    if (t.resolved) continue;
    for (let l = t.startLine; l <= t.endLine; l++) set.add(`${t.side === 'old' ? 'o' : 'n'}${l}`);
  }
  return set;
}

function findRow(view, side, line) {
  if (side === 'old') return view.querySelector(`.r[data-o="${line}"]`);
  return view.querySelector(`.r[data-n="${line}"]`);
}

function placeThreads(view, threads, tab) {
  const byRow = new Map();
  for (const t of threads) {
    const key = threadLineKey(t);
    if (!byRow.has(key)) byRow.set(key, []);
    byRow.get(key).push(t);
  }
  for (const [, list] of byRow) {
    const row = findRow(view, list[0].side, list[0].endLine);
    if (!row) continue;
    row.after(h('div', { class: 'thread-row' }, list.map((t) => threadCard(t))));
  }
  if (tab.composer) {
    const row = findRow(view, tab.composer.side, tab.composer.end);
    if (row) row.after(h('div', { class: 'thread-row' }, composerCard(tab)));
    else tab.composer = null;
  }
}

function outdatedBanner(tab) {
  const stale = threadsFor(tab.path).filter((t) => t.outdated || (tabHasSide(t, tab) && !onShownVersion(t, tab)));
  if (!stale.length) return null;
  return h('details', { class: 'outdated-banner', open: openOutdated.has(tab.path), ontoggle: (e) => (e.target.open ? openOutdated.add(tab.path) : openOutdated.delete(tab.path)) },
    h('summary', {}, icon('comment'), `${plural(stale.length, 'thread')} not shown inline: the code changed, or they are on another version`),
    h('div', { class: 'thread-row' }, stale.map((t) => threadCard(t))));
}

function lineLabel(start, end) {
  return start === end ? `line ${end}` : `lines ${start}–${end}`;
}

export function avatar(c, size = '') {
  if (c?.author === 'claude') return h('span', { class: `avatar claude ${size}`, title: 'Claude' }, icon('sparkle'));
  if (c?.author === 'github') return h('span', { class: `avatar github ${size}`, title: `@${c.login} on GitHub` }, c.login.slice(0, 1).toUpperCase());
  return h('span', { class: `avatar you ${size}`, title: 'You' }, 'Y');
}

const authorName = (c) => (c.author === 'claude' ? 'Claude' : c.author === 'github' ? `@${c.login}` : 'You');

const externalLink = (url, cls, ...children) => h('a', { class: cls, href: url, target: '_blank', rel: 'noopener noreferrer' }, ...children);

// reviewVerdict shows the verdict of a GitHub review, when it has one.
function reviewVerdict(c) {
  if (c.review === 'APPROVED') return h('span', { class: 'pill ok' }, icon('checkCircle'), 'Approved');
  if (c.review === 'CHANGES_REQUESTED') return h('span', { class: 'pill warn' }, 'Changes requested');
  return null;
}

export function commentBody(c) {
  return h('div', { class: `comment ${c.author}` }, avatar(c), h('div', { class: 'comment-main' },
    h('div', { class: 'comment-meta' }, h('b', {}, authorName(c)), reviewVerdict(c),
      h('span', { class: 'muted', title: new Date(c.createdAt).toLocaleString() }, timeAgo(c.createdAt)),
      h('span', { class: 'grow' }),
      c.author === 'you' ? [
        h('button', { class: 'icon-btn xs', title: 'Edit', 'aria-label': 'Edit comment', onclick: () => { editing.add(c.id); render(); } }, icon('edit')),
        h('button', { class: 'icon-btn xs', title: 'Delete', 'aria-label': 'Delete comment', onclick: () => deleteComment(c) }, icon('trash')),
      ] : null,
      c.url ? externalLink(c.url, 'icon-btn xs', icon('open')) : null),
    h('div', { class: 'md', html: c.html })));
}

function threadCard(t) {
  const collapsed = t.resolved && !shownResolved.has(t.id);
  const last = t.comments[t.comments.length - 1];
  const card = h('div', { class: `thread${t.resolved ? ' resolved' : ''}${t.outdated ? ' outdated' : ''}`, id: `thread-${t.id}`, dataset: { thread: t.id } },
    h('div', { class: 'thread-head' },
      h('span', { class: 'thread-where' }, icon('comment'), `${t.side === 'old' ? 'Base ' : ''}${lineLabel(t.startLine, t.endLine)}`),
      t.github ? externalLink(t.github.url, 'pill github', `GitHub #${t.github.pr}`) : null,
      t.side === 'new' && t.ref && !t.github ? h('span', { class: 'pill', title: `On commit ${t.ref}` }, `commit ${t.ref.slice(0, 7)}`) : null,
      t.outdated ? h('span', { class: 'pill warn' }, 'Outdated') : null,
      t.resolved ? h('span', { class: 'pill ok' }, icon('check'), 'Resolved') : null,
      !t.resolved && last?.author === 'claude' ? h('span', { class: 'pill claude' }, 'Claude replied') : null,
      h('span', { class: 'grow' }),
      collapsed ? h('button', { class: 'link-btn', onclick: () => { shownResolved.add(t.id); render(); } }, `Show ${plural(t.comments.length, 'comment')}`) : null,
      t.resolved && !collapsed ? h('button', { class: 'link-btn', onclick: () => { shownResolved.delete(t.id); render(); } }, 'Hide') : null,
      h('button', { class: 'icon-btn sm', title: 'Ask Claude about this thread', 'aria-label': 'Ask Claude about this thread', onclick: () => { addContext({ kind: 'thread', threadId: t.id, path: t.path, start: t.startLine, end: t.endLine }); focusComposer(); } }, icon('claude')),
      h('button', { class: 'icon-btn sm', title: 'Copy link for chat', 'aria-label': 'Copy thread link', onclick: () => copy(`[thread on ${basename(t.path)}:${t.endLine}](#thread-${t.id})`) }, icon('link'))),
    collapsed ? null : [
      h('div', { class: 'comments' }, t.comments.map((c) => commentView(t, c))),
      replyBox(t),
    ]);
  return card;
}

function commentView(t, c) {
  if (editing.has(c.id)) {
    const key = `edit:${c.id}`;
    const ta = textarea(key, c.body, 'Edit comment');
    const save = async () => {
      try {
        await api(`/api/comments/${c.id}`, { method: 'PATCH', body: { body: ta.value } });
        editing.delete(c.id);
        drafts.delete(key);
        render();
      } catch (err) { toast(err.message, 'error'); }
    };
    submitOnModEnter(ta, save);
    return h('div', { class: 'comment' }, avatar(c), h('div', { class: 'comment-main' }, ta,
      h('div', { class: 'row-actions' }, h('button', { class: 'btn', onclick: () => { editing.delete(c.id); drafts.delete(key); render(); } }, 'Cancel'), h('button', { class: 'btn primary', onclick: save }, 'Save'))));
  }
  return commentBody(c);
}

async function deleteComment(c) {
  try {
    await api(`/api/comments/${c.id}`, { method: 'DELETE' });
  } catch (err) { toast(err.message, 'error'); }
}

function replyBox(t) {
  // lreview only reads GitHub, so a GitHub thread is answered there.
  if (t.github) return h('div', { class: 'reply-collapsed' }, externalLink(t.github.url, 'btn', icon('open'), 'Reply on GitHub'));
  const key = `reply:${t.id}`;
  const resolve = h('button', { class: 'btn', onclick: () => setResolved(t, !t.resolved) }, icon(t.resolved ? 'refresh' : 'checkCircle'), t.resolved ? 'Unresolve' : 'Resolve');
  if (!openReplies.has(t.id) && !drafts.get(key)) {
    return h('div', { class: 'reply-collapsed' },
      h('button', { class: 'fake-input', onclick: () => { openReplies.add(t.id); render(); $(`[data-draft="${key}"]`)?.focus(); } }, 'Reply…'),
      resolve);
  }
  const ta = textarea(key, '', 'Reply… Markdown works. ' + kbd('Mod+Enter') + ' sends.');
  const send = async (askClaude) => {
    const body = ta.value.trim();
    if (!body) return;
    try {
      await api(`/api/threads/${t.id}/comments`, { method: 'POST', body: { body } });
      drafts.delete(key);
      openReplies.delete(t.id);
      render();
      if (askClaude) askClaudeAboutThread(t, body);
    } catch (err) { toast(err.message, 'error'); }
  };
  submitOnModEnter(ta, () => send(false));
  return h('div', { class: 'reply-open' }, ta, h('div', { class: 'row-actions' },
    resolve, h('span', { class: 'grow' }),
    h('button', { class: 'btn', onclick: () => { openReplies.delete(t.id); drafts.delete(key); render(); } }, 'Cancel'),
    h('button', { class: 'btn claude', onclick: () => send(true), title: 'Reply, then ask Claude to answer in the chat' }, icon('claude'), 'Reply & ask Claude'),
    h('button', { class: 'btn primary', onclick: () => send(false) }, 'Reply')));
}

async function setResolved(t, resolved) {
  try {
    await api(`/api/threads/${t.id}`, { method: 'PATCH', body: { resolved } });
  } catch (err) { toast(err.message, 'error'); }
}

function textarea(key, initial, placeholder) {
  const ta = h('textarea', { class: 'input', rows: '3', placeholder, dataset: { draft: key }, 'aria-label': placeholder });
  ta.value = drafts.get(key) ?? initial;
  ta.addEventListener('input', () => drafts.set(key, ta.value));
  ta.addEventListener('keydown', (e) => e.stopPropagation());
  return ta;
}

function submitOnModEnter(ta, fn) {
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && modKey(e)) { e.preventDefault(); fn(); }
    if (e.key === 'Escape') ta.blur();
  });
}

function composerCard(tab) {
  const c = tab.composer;
  const key = `new:${tab.path}:${c.side}:${c.start}-${c.end}`;
  const ta = textarea(key, '', `Comment on ${lineLabel(c.start, c.end)}. Markdown works.`);
  const submit = async (askClaude) => {
    const body = ta.value.trim();
    if (!body) return ta.focus();
    try {
      const t = await api('/api/threads', { method: 'POST', body: { path: tab.path, side: c.side, ref: sideRef(c.side, tab), start: c.start, end: c.end, body } });
      drafts.delete(key);
      tab.composer = null;
      tab.preview = false;
      emit('tabs');
      await loadReview();
      if (askClaude) askClaudeAboutThread(t, body);
    } catch (err) { toast(err.message, 'error'); }
  };
  submitOnModEnter(ta, () => submit(false));
  if (!c.focused) { // Focus once. A later re-render must not pull focus from the chat.
    c.focused = true;
    queueMicrotask(() => ta.focus());
  }
  return h('div', { class: 'thread composer' },
    h('div', { class: 'thread-head' }, h('span', { class: 'thread-where' }, icon('plus'), `New comment on ${c.side === 'old' ? 'base ' : ''}${lineLabel(c.start, c.end)}`)),
    ta,
    h('div', { class: 'row-actions' },
      h('span', { class: 'muted small' }, kbd('Mod+Enter'), ' to comment'),
      h('span', { class: 'grow' }),
      h('button', { class: 'btn', onclick: () => { tab.composer = null; drafts.delete(key); render(); } }, 'Cancel'),
      h('button', { class: 'btn claude', title: 'Comment, then ask Claude in the chat', onclick: () => submit(true) }, icon('claude'), 'Comment & ask Claude'),
      h('button', { class: 'btn primary', onclick: () => submit(false) }, 'Comment')));
}

function askClaudeAboutThread(t, text) {
  startChat({ text, contexts: [{ kind: 'thread', threadId: t.id, path: t.path, start: t.startLine, end: t.endLine }] });
}

function openComposer(side, start, end) {
  if (!current || current.tab.ref) return;
  current.tab.composer = { side, start: Math.min(start, end), end: Math.max(start, end) };
  render();
}

/* ---------- interactions ---------- */

function rowSide(row, target) {
  // In split view the column decides; in unified view the row decides.
  const inLeft = target?.closest?.('.cl, .go');
  if (row.classList.contains('s')) {
    if (inLeft && row.dataset.o) return { side: 'old', line: +row.dataset.o };
    if (row.dataset.n) return { side: 'new', line: +row.dataset.n };
    if (row.dataset.o) return { side: 'old', line: +row.dataset.o };
    return null;
  }
  if (row.dataset.n) return { side: 'new', line: +row.dataset.n };
  if (row.dataset.o) return { side: 'old', line: +row.dataset.o };
  return null;
}

let drag = null; // gutter drag that becomes a new comment range

window.addEventListener('mouseup', () => {
  if (!drag) return;
  const d = drag;
  drag = null;
  openComposer(d.side, d.start, d.end);
});

function bindView(scroller) {
  scroller.addEventListener('mousedown', (e) => {
    const gutter = e.target.closest('.g');
    const row = e.target.closest('.r');
    if (gutter && row && e.button === 0) {
      const at = rowSide(row, e.target);
      if (!at || current.tab.ref) return;
      e.preventDefault();
      const composer = current.tab.composer;
      if (e.shiftKey && composer && composer.side === at.side) return openComposer(at.side, composer.start, at.line);
      drag = { side: at.side, start: at.line, end: at.line };
      markSelecting(scroller, drag);
      return;
    }
    if (modKey(e) && e.target.closest('.c .i')) e.preventDefault();
  });
  scroller.addEventListener('mouseover', (e) => {
    if (drag) {
      const row = e.target.closest('.r');
      const at = row && rowSide(row, drag.side === 'old' ? row.querySelector('.go') : row.querySelector('.gn'));
      if (at && at.side === drag.side) { drag.end = at.line; markSelecting(scroller, drag); }
      return;
    }
    const ident = e.target.closest('.c .i');
    if (ident) scheduleHover(ident);
  });
  scroller.addEventListener('mouseout', (e) => {
    if (e.target.closest('.c .i')) { clearTimeout(hoverTimer); hidePopoverSoon(); }
  });
  scroller.addEventListener('click', (e) => {
    const gapBtn = e.target.closest('.gap-btn');
    if (gapBtn) return expandGap(current.tab, gapBtn.closest('.gap'), gapBtn.dataset.dir);
    const gap = e.target.closest('.gap');
    if (gap) return expandGap(current.tab, gap, 'all');
    const link = e.target.closest('.md a[href]');
    if (link) return; // the document click handler at the end of this file follows markdown links
    const ident = e.target.closest('.c .i');
    if (ident && window.getSelection().isCollapsed) {
      const row = ident.closest('.r');
      const caret = { name: ident.textContent, path: current.tab.path, line: +(row?.dataset.n || row?.dataset.ln || 0) };
      if (modKey(e)) {
        e.preventDefault();
        return goToDeclaration(caret);
      }
      setCaret(caret, ident);
    }
  });
  scroller.addEventListener('mouseup', (e) => setTimeout(() => selectionToolbar(e), 0));
  scroller.addEventListener('scroll', () => { hideSelectionToolbar(); requestAnimationFrame(updateBreadcrumb); }, { passive: true });
}

function markSelecting(scroller, d) {
  const lo = Math.min(d.start, d.end);
  const hi = Math.max(d.start, d.end);
  $$('.r', scroller).forEach((r) => {
    const v = d.side === 'old' ? +r.dataset.o : +r.dataset.n;
    r.classList.toggle('selecting', v >= lo && v <= hi && !!v);
  });
}

function setCaret(caret, el) {
  state.caret = caret;
  $$('#editor .occ, #editor .caret').forEach((x) => x.classList.remove('occ', 'caret'));
  $$('#editor .c .i').forEach((x) => { if (x.textContent === caret.name) x.classList.add('occ'); });
  el.classList.add('caret');
  emit('caret');
}

let hoverTimer = null;

function scheduleHover(el) {
  clearTimeout(hoverTimer);
  hoverTimer = setTimeout(async () => {
    if (!el.isConnected || !window.getSelection().isCollapsed) return;
    const name = el.textContent;
    const path = current?.tab.path;
    const key = `${name}|${path}`;
    if (!hoverCache.has(key)) hoverCache.set(key, api(`/api/hover?${qs({ name, path })}`).catch(() => { hoverCache.delete(key); return null; }));
    const res = await hoverCache.get(key);
    const row = el.closest('.r');
    const line = +(row?.dataset.n || row?.dataset.ln || 0);
    const defs = (res?.defs || []).filter((d) => !(d.path === path && d.line === line));
    if (!defs.length || !el.matches(':hover')) return;
    popover(el.getBoundingClientRect(), h('div', { class: 'quickdoc' },
      defs.map((d) => h('div', { class: 'qd-item' },
        h('pre', { class: 'qd-sig' }, d.text),
        d.doc ? h('pre', { class: 'qd-doc' }, d.doc) : null,
        h('button', { class: 'qd-loc', onclick: () => { hidePopover(); openPath(d.path, d.line); } }, icon('file'), `${d.path}:${d.line}`))),
      res.total > defs.length + 1 ? h('div', { class: 'muted small' }, `${res.total} declarations. ${kbd('Mod+Click')} to choose.`) : null,
      h('div', { class: 'qd-hint' }, kbd('Mod+Click'), ' declaration · ', kbd('Alt+F7'), ' usages')));
  }, HOVER_DELAY);
}

/* ---------- selection toolbar ---------- */

let selectionBar = null;

function hideSelectionToolbar() {
  selectionBar?.remove();
  selectionBar = null;
}

// selectedRange maps the text selection in the code to a side and line range.
function selectedRange() {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !current) return null;
  const a = sel.anchorNode?.parentElement?.closest('.r');
  const b = sel.focusNode?.parentElement?.closest('.r');
  if (!a || !b || !$('#editor').contains(a)) return null;
  const sa = rowSide(a, sel.anchorNode.parentElement);
  const sb = rowSide(b, sel.focusNode.parentElement);
  if (current.tab.ref) {
    const la = +a.dataset.ln;
    const lb = +b.dataset.ln;
    return la && lb ? { side: 'base', start: Math.min(la, lb), end: Math.max(la, lb), text: sel.toString() } : null;
  }
  if (!sa || !sb || sa.side !== sb.side) return null;
  return { side: sa.side, start: Math.min(sa.line, sb.line), end: Math.max(sa.line, sb.line), text: sel.toString() };
}

function selectionToolbar() {
  hideSelectionToolbar();
  const range = selectedRange();
  if (!range) return;
  const rect = window.getSelection().getRangeAt(0).getBoundingClientRect();
  const tab = current.tab;
  const ref = sideRef(range.side, tab);
  const singleWord = /^[A-Za-z_$][\w$]*$/.test(range.text.trim());
  selectionBar = h('div', { class: 'selection-bar', role: 'toolbar' },
    range.side !== 'base' ? h('button', { onclick: () => { hideSelectionToolbar(); openComposer(range.side, range.start, range.end); } }, icon('comment'), 'Comment') : null,
    h('button', { onclick: () => { hideSelectionToolbar(); addContext({ kind: 'selection', path: tab.path, ref, start: range.start, end: range.end }); focusComposer(); } }, icon('claude'), 'Ask Claude', h('kbd', {}, kbd('Mod+I'))),
    singleWord ? h('button', { onclick: () => { hideSelectionToolbar(); findUsages(range.text.trim()); } }, icon('usages'), 'Usages') : null);
  document.body.append(selectionBar);
  selectionBar.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - selectionBar.offsetWidth - 8))}px`;
  selectionBar.style.top = `${Math.max(8, rect.top - selectionBar.offsetHeight - 8)}px`;
}

// askAboutSelection backs Mod+I: the selection, else the caret line.
export function askAboutSelection() {
  const range = selectedRange();
  if (range && current) {
    const ref = sideRef(range.side, current.tab);
    addContext({ kind: 'selection', path: current.tab.path, ref, start: range.start, end: range.end });
  } else if (current) {
    addContext({ kind: current.tab.kind === 'diff' ? 'diff' : 'file', path: current.tab.path });
  }
  hideSelectionToolbar();
  focusComposer();
}

document.addEventListener('mousedown', (e) => {
  if (selectionBar && !selectionBar.contains(e.target)) hideSelectionToolbar();
});

/* ---------- reveal and change navigation ---------- */

function reveal(loc) {
  const scroller = $('#editor .scroller');
  if (!scroller) return;
  if (loc.threadId) {
    const card = $(`#thread-${CSS.escape(loc.threadId)}`);
    const group = card?.closest('details');
    if (group) group.open = true;
    if (card) {
      card.scrollIntoView({ block: 'center' });
      flash([card]);
      return;
    }
  }
  if (!loc.line) {
    if (current.tab.kind === 'diff') scrollToChange(1, true);
    return;
  }
  const end = loc.endLine || loc.line;
  const attr = current.tab.ref ? 'ln' : 'n';
  let rows = $$(`.r`, scroller).filter((r) => {
    const v = +r.dataset[attr];
    return v >= loc.line && v <= end;
  });
  // A diff hides unchanged lines. Unfold the target lines once, then look again.
  if (!rows.length && current.tab.kind === 'diff' && !loc.unfolded) {
    for (let n = loc.line; n <= end; n++) current.tab.expanded.add(n);
    render();
    return reveal({ ...loc, threadId: '', unfolded: true });
  }
  if (!rows.length) return;
  rows[0].scrollIntoView({ block: 'center' });
  flash(rows);
}

function flash(els) {
  // Reading offsetWidth forces a layout, so the animation starts again when the class comes back.
  els.forEach((el) => { el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash'); });
}

function changeBlocks(scroller) {
  const rows = [...new Set($$('.r.add, .r.del, .r .c.add, .r .c.del', scroller).map((el) => el.closest('.r')))];
  return rows.filter((r) => {
    const prev = r.previousElementSibling;
    return !(prev && (prev.matches('.add, .del') || prev.querySelector('.c.add, .c.del')));
  });
}

let lastChange = null; // the change block that F7 moved to last
const CHANGE_TOP_MARGIN = 40; // pixels: F7 skips a change this close to the top, because F7 is already on it
const CHANGE_CONTEXT_ABOVE = 60; // pixels: show about three lines above the change F7 lands on

// scrollToChange is F7 / Shift+F7: next change here, then the next changed file.
export function scrollToChange(dir, fromTop = false) {
  const scroller = $('#editor .scroller');
  if (!scroller || current?.tab.kind !== 'diff') return false;
  const blocks = changeBlocks(scroller);
  const view = scroller.getBoundingClientRect();
  const mid = fromTop ? -Infinity : view.top + CHANGE_TOP_MARGIN;
  // Step from the block F7 visited last while it is on screen. A short file cannot scroll it past the top.
  const visited = !fromTop && lastChange?.isConnected ? blocks.indexOf(lastChange) : -1;
  const lastRect = lastChange?.getBoundingClientRect();
  const onScreen = visited >= 0 && lastRect.bottom > view.top && lastRect.top < view.bottom;
  const target = onScreen ? blocks[visited + dir]
    : dir > 0 ? blocks.find((b) => b.getBoundingClientRect().top > mid + 1)
      : [...blocks].reverse().find((b) => b.getBoundingClientRect().top < view.top - 1);
  if (target) {
    lastChange = target;
    target.scrollIntoView({ block: fromTop ? 'center' : 'start' });
    if (!fromTop) scroller.scrollTop -= CHANGE_CONTEXT_ABOVE;
    flash([target]);
    return true;
  }
  if (fromTop) return false;
  const files = state.changes?.files || [];
  const i = files.findIndex((f) => f.path === current.tab.path);
  const next = files[i + dir];
  if (next) openDiff(next.path);
  else toast(dir > 0 ? 'Last change in the last file' : 'First change in the first file');
  return true;
}

function updateBreadcrumb() {
  const el = $('#crumb-symbol');
  if (!el || !current) return;
  const line = currentLine();
  const chain = [];
  for (const d of current.outline) {
    if (d.line > line + 2) break;
    while (chain.length && chain[chain.length - 1].indent >= d.indent) chain.pop();
    if (d.kind !== 'field' && d.kind !== 'constant') chain.push(d);
  }
  el.replaceChildren(...chain.slice(-3).map((d) => h('button', { class: 'crumb-sym', onclick: () => navigate({ ...activeTab(), line: d.line }) }, symbolBadge(d.kind), d.name)));
}

function copy(text) {
  if (!navigator.clipboard) return toast(text);
  navigator.clipboard.writeText(text).then(() => toast('Link copied. Paste it in the chat.'), () => toast(text));
}

// Clicking code links inside markdown anywhere navigates in the app.
document.addEventListener('click', (e) => {
  const a = e.target.closest('.md a[href]');
  if (!a) return;
  const href = a.getAttribute('href');
  if (href.startsWith('#thread-')) {
    e.preventDefault();
    const t = state.review.threads.find((x) => x.id === href.slice(8));
    if (t) openThread(t);
    return;
  }
  const link = parseCodeHref(href);
  if (link) {
    e.preventDefault();
    openCodeLink(link);
  } else if (/^https?:/.test(href)) {
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
  }
});
