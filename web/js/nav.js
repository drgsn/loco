// Editor tabs, navigation history, "Go to" popups, declarations, and the usages panel.
import { state, emit, changedFile, rememberRecent, resolvePath, filesLoaded } from './state.js';
import { $, h, icon, api, qs, fuzzy, marked, markedName, basename, dirname, plural, kbd } from './util.js';
import { quickPick, toast, modal } from './popups.js';
import { showTab, currentLine, currentOutline } from './editor.js';
import { commands } from './main.js';

const MAX_TABS = 14;

const tabKey = (loc) => `${loc.kind}:${loc.path}@${loc.ref || ''}`;

function hashFor(loc) {
  const params = new URLSearchParams();
  if (loc.ref) params.set('ref', loc.ref);
  if (loc.line) params.set('L', loc.line);
  if (loc.threadId) params.set('thread', loc.threadId);
  const query = params.toString();
  return `#/${loc.kind}/${loc.path.split('/').map(encodeURIComponent).join('/')}${query ? `?${query}` : ''}`;
}

export function locFromHash(hash = location.hash) {
  const m = hash.match(/^#\/(diff|file)\/([^?]+)(?:\?(.*))?$/);
  if (!m) return null;
  let path;
  try { path = decodeURIComponent(m[2]); } catch { return null; }
  const params = new URLSearchParams(m[3] || '');
  return { kind: m[1], path, ref: params.get('ref') || '', line: +params.get('L') || 0, threadId: params.get('thread') || '' };
}

export const activeTab = () => state.tabs.find((t) => t.key === state.activeKey);

function openTab(loc, preview) {
  const key = tabKey(loc);
  let tab = state.tabs.find((t) => t.key === key);
  if (tab) {
    if (!preview) tab.preview = false;
    return tab;
  }
  tab = { key, kind: loc.kind, path: loc.path, ref: loc.ref || '', preview };
  const previewIndex = preview ? state.tabs.findIndex((t) => t.preview) : -1;
  if (previewIndex >= 0) {
    state.tabs[previewIndex] = tab;
  } else {
    const activeIndex = state.tabs.findIndex((t) => t.key === state.activeKey);
    state.tabs.splice(activeIndex + 1, 0, tab);
  }
  while (state.tabs.length > MAX_TABS) {
    const victim = state.tabs.findIndex((t) => t.key !== key && t.key !== state.activeKey);
    state.tabs.splice(victim, 1);
  }
  return tab;
}

// navigate opens a location in a tab and records it in browser history, so Back returns here.
export function navigate(loc, { push = true, preview = false } = {}) {
  if (!loc?.path) return;
  if (push && state.activeKey) {
    const here = activeTab();
    if (here) history.replaceState(null, '', hashFor({ ...here, line: currentLine() }));
  }
  const tab = openTab(loc, preview);
  state.activeKey = tab.key;
  if (push) history.pushState(null, '', hashFor(loc));
  rememberRecent(loc.path);
  renderTabs();
  emit('active');
  showTab(tab, loc);
}

export function openPath(path, line, opts = {}) {
  navigate({ kind: 'file', path, line, endLine: opts.endLine, ref: opts.ref || '', threadId: opts.threadId }, opts);
}

export function openDiff(path, opts = {}) {
  navigate({ kind: 'diff', path, line: opts.line, threadId: opts.threadId }, opts);
}

// openThread shows a thread where it lives: in the diff if the file changed, else in the file.
export function openThread(thread) {
  if (changedFile(thread.path)) openDiff(thread.path, { threadId: thread.id, line: thread.endLine });
  else openPath(thread.path, thread.endLine, { threadId: thread.id });
}

// openCodeLink follows a "path#L10-L20" link from chat or a comment.
export function openCodeLink(link) {
  const path = resolvePath(link.path);
  if (!path) return toast(`${link.path} is not in this repository`, 'error');
  openPath(path, link.start, { endLine: link.end });
}

export function closeTab(key) {
  const i = state.tabs.findIndex((t) => t.key === key);
  if (i < 0) return;
  state.tabs.splice(i, 1);
  if (state.activeKey === key) {
    const next = state.tabs[Math.min(i, state.tabs.length - 1)];
    state.activeKey = next?.key || null;
    if (next) {
      history.replaceState(null, '', hashFor(next));
      showTab(next, { ...next });
    } else {
      history.replaceState(null, '', '#');
      showTab(null);
    }
  }
  renderTabs();
  emit('active');
}

export function renderTabs() {
  const bar = $('#tabs');
  const names = state.tabs.map((t) => basename(t.path));
  bar.replaceChildren(...state.tabs.map((tab) => {
    const name = basename(tab.path);
    const clash = names.filter((n) => n === name).length > 1;
    const f = changedFile(tab.path);
    const el = h('div', {
      class: `tab${tab.key === state.activeKey ? ' active' : ''}${tab.preview ? ' preview' : ''}`,
      role: 'tab', 'aria-selected': tab.key === state.activeKey ? 'true' : 'false', title: tab.path, dataset: { key: tab.key },
      onclick: () => navigate({ ...tab }, { push: true }),
      ondblclick: () => { tab.preview = false; renderTabs(); },
      onauxclick: (e) => { if (e.button === 1) closeTab(tab.key); },
    },
    icon(tab.kind === 'diff' ? 'diff' : 'file', tab.kind === 'diff' ? 'tab-diff' : ''),
    h('span', { class: `tab-name${f ? ` st-${f.status}` : ''}` }, name),
    clash ? h('span', { class: 'tab-dir' }, basename(dirname(tab.path))) : null,
    tab.ref ? h('span', { class: 'tab-dir' }, 'base') : null,
    h('button', { class: 'tab-close', 'aria-label': `Close ${name}`, onclick: (e) => { e.stopPropagation(); closeTab(tab.key); } }, icon('x')));
    return el;
  }));
  bar.querySelector('.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

window.addEventListener('popstate', () => {
  const loc = locFromHash();
  if (loc) navigate(loc, { push: false });
});

function fileItem(path, idx, query) {
  const f = changedFile(path);
  return {
    path,
    icon: icon('file', f ? `st-${f.status}` : ''),
    label: markedName(path, idx),
    detail: dirname(path),
    badge: f ? f.status : '',
    query,
  };
}

function matchFiles(query, limit = 60) {
  const lineMatch = query.match(/^(.*?)(?::(\d+))?$/);
  const q = lineMatch[1].trim();
  if (!q) return state.recent.filter((p) => state.fileSet.has(p)).slice(0, limit).map((p) => fileItem(p, [], query));
  const scored = [];
  for (const p of state.files) {
    const m = fuzzy(q, p);
    if (m) scored.push([m.score, p, m.idx]);
  }
  scored.sort((a, b) => b[0] - a[0] || a[1].length - b[1].length);
  return scored.slice(0, limit).map(([, p, idx]) => fileItem(p, idx, query));
}

const KIND_BADGE = { class: 'C', method: 'm', constructor: 'm', field: 'f', constant: 'k' };
export const symbolBadge = (kind, style = '') => h('span', { class: `sym sym-${kind}`, style }, KIND_BADGE[kind] || '·');

function symbolItem(d) {
  return {
    def: d,
    icon: symbolBadge(d.kind),
    label: d.name,
    detail: `${d.path}:${d.line}`,
  };
}

async function matchSymbols(query) {
  if (!query.trim()) return [];
  const { symbols } = await api(`/api/symbols?${qs({ q: query.trim() })}`);
  return symbols.map(symbolItem);
}

function matchActions(query) {
  return commands
    .map((c) => ({ c, m: fuzzy(query, c.label) }))
    .filter((x) => x.m)
    .sort((a, b) => b.m.score - a.m.score)
    .map(({ c, m }) => ({ action: c, icon: icon(c.icon || 'keyboard'), label: marked(c.label, m.idx), detail: c.keys ? kbd(c.keys) : '' }));
}

function pickResult(item, query) {
  if (item.action) return item.action.run();
  if (item.def) return openPath(item.def.path, item.def.line);
  const line = +(query.match(/:(\d+)$/)?.[1] || 0);
  if (changedFile(item.path) && !line) return openDiff(item.path);
  openPath(item.path, line);
}

export function searchEverywhere(initialTab = 'all') {
  quickPick({
    title: 'Search Everywhere',
    placeholder: 'Files, symbols, and actions. Add :line to jump.',
    tabs: [{ id: 'all', label: 'All' }, { id: 'files', label: 'Files' }, { id: 'symbols', label: 'Symbols' }, { id: 'actions', label: 'Actions' }],
    initialTab,
    hint: 'Tab switches',
    source: async (q, tab) => {
      if (tab === 'symbols') return matchSymbols(q);
      if (tab === 'actions') return matchActions(q);
      await filesLoaded;
      if (tab === 'files') return matchFiles(q);
      const [files, symbols] = [matchFiles(q, 12), q.trim() ? await matchSymbols(q).catch(() => []) : []];
      return [...files, ...symbols.slice(0, 12), ...(q.trim() ? matchActions(q).slice(0, 5) : [])];
    },
    onPick: (item, { query }) => pickResult(item, query),
  });
}

export const goToFile = () => quickPick({
  title: 'Go to File', placeholder: 'File name, path, or name:line', source: async (q) => { await filesLoaded; return matchFiles(q); }, onPick: (item, { query }) => pickResult(item, query),
});

export const goToSymbol = () => quickPick({
  title: 'Go to Symbol', placeholder: 'Class, method, or field. CamelCase humps work.', source: matchSymbols, onPick: (item) => pickResult(item, ''),
});

export const findAction = () => quickPick({
  title: 'Find Action', placeholder: 'Action name', source: async (q) => matchActions(q), onPick: (item) => pickResult(item, ''),
});

export function recentFiles() {
  quickPick({
    title: 'Recent Files',
    placeholder: 'Filter recent files',
    source: async (q) => state.recent.filter((p) => state.fileSet.has(p) && p !== activeTab()?.path).map((p) => ({ p, m: fuzzy(q, p) })).filter((x) => x.m)
      .map(({ p, m }) => fileItem(p, m.idx, q)),
    onPick: (item) => (changedFile(item.path) ? openDiff(item.path) : openPath(item.path)),
  });
}

export function fileStructure() {
  const tab = activeTab();
  const outline = currentOutline();
  if (!tab || !outline.length) return toast('No structure for this file');
  const minIndent = Math.min(...outline.map((d) => d.indent));
  quickPick({
    title: `Structure of ${basename(tab.path)}`,
    placeholder: 'Filter members',
    source: async (q) => outline.map((d) => ({ d, m: fuzzy(q, d.name) })).filter((x) => x.m).map(({ d, m }) => ({
      def: d,
      icon: symbolBadge(d.kind, q ? '' : `margin-left:${Math.min(d.indent - minIndent, 16) * 4}px`),
      label: marked(d.name, m.idx),
      detail: `:${d.line}`,
    })),
    onPick: (item) => {
      const t = activeTab();
      navigate({ ...t, line: item.def.line });
    },
  });
}

export function goToLine() {
  const tab = activeTab();
  if (!tab) return;
  const input = h('input', { class: 'input', placeholder: 'Line number', inputmode: 'numeric', 'aria-label': 'Line number' });
  const go = () => {
    const line = parseInt(input.value, 10);
    if (line > 0) navigate({ ...tab, line });
  };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); close(); go(); } });
  const close = modal({ title: 'Go to Line', body: input, width: 340, actions: [{ label: 'Go', primary: true, run: go }] });
  input.focus();
}

// goToDeclaration jumps like IntelliJ's Cmd+B: one hit jumps, many hits ask, on a declaration it finds usages.
export async function goToDeclaration({ name, path, line }) {
  let res;
  try {
    res = await api(`/api/definition?${qs({ name, path, line })}`);
  } catch (err) {
    return toast(err.message, 'error');
  }
  if (res.atDefinition) return findUsages(name);
  const defs = res.defs;
  if (!defs.length) return toast(res.indexReady ? `Cannot find a declaration of ${name}` : 'Still indexing the project. Try again in a moment.');
  const sameFile = defs.filter((d) => d.path === path);
  if (defs.length === 1 || sameFile.length === 1) {
    const d = sameFile[0] || defs[0];
    return openPath(d.path, d.line);
  }
  quickPick({
    title: `Choose declaration of ${name}`,
    placeholder: 'Filter by path',
    source: async (q) => defs.map((d) => ({ d, m: fuzzy(q, d.path) })).filter((x) => x.m).map(({ d }) => ({ ...symbolItem(d), label: d.text, detail: `${d.path}:${d.line}` })),
    onPick: (item) => openPath(item.def.path, item.def.line),
  });
}

export async function findUsages(name) {
  const panel = $('#bottom');
  panel.hidden = false;
  const body = h('div', { class: 'usages-body' }, h('div', { class: 'muted pad' }, 'Searching…'));
  const meta = h('span', { class: 'panel-meta' });
  panel.replaceChildren(
    h('div', { class: 'panel-head' }, icon('usages'), h('span', { class: 'panel-title' }, 'Usages of ', h('code', {}, name)),
      meta,
      h('button', { class: 'icon-btn', 'aria-label': 'Close usages', onclick: () => { panel.hidden = true; } }, icon('x'))),
    body);
  let res;
  try {
    res = await api(`/api/usages?${qs({ name })}`);
  } catch (err) {
    body.replaceChildren(h('div', { class: 'error pad' }, err.message));
    return;
  }
  const byPath = new Map();
  for (const u of res.usages) {
    if (!byPath.has(u.path)) byPath.set(u.path, []);
    byPath.get(u.path).push(u);
  }
  meta.textContent = `${res.truncated ? `${res.usages.length}+ results` : plural(res.usages.length, 'result')} in ${plural(byPath.size, 'file')}`;
  const re = new RegExp(`(?<![\\w$])${name.replace(/\$/g, '\\$')}(?![\\w$])`);
  body.replaceChildren(...[...byPath].map(([path, uses]) => {
    const f = changedFile(path);
    return h('div', { class: 'usage-file' },
      h('div', { class: 'usage-path' }, icon('file', f ? `st-${f.status}` : ''), h('b', {}, basename(path)), h('span', { class: 'muted' }, dirname(path)), h('span', { class: 'count' }, uses.length)),
      uses.map((u) => {
        const m = u.text.match(re);
        const text = m ? [u.text.slice(0, m.index), h('mark', {}, m[0]), u.text.slice(m.index + m[0].length)] : [u.text];
        return h('button', { class: 'usage', onclick: () => openPath(u.path, u.line) }, h('span', { class: 'usage-line' }, u.line), h('span', { class: 'usage-text' }, text));
      }));
  }));
  if (!res.usages.length) body.replaceChildren(h('div', { class: 'muted pad' }, `No usages of ${name}`));
}
