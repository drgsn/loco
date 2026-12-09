// The Claude chat panel: messages, streaming, rich context chips, @mentions, images, and link peeks.
import { state, on, compareParams, resolvePath, changedFile, filesLoaded, filesLoadDone } from './state.js';
import { $, h, icon, api, qs, fuzzy, markedName, basename, dirname, kbd, timeAgo, parseCodeHref } from './util.js';
import { toast, popover, hidePopoverSoon, hidePopover, modal } from './popups.js';
import { openPath, openDiff, openThread, openCodeLink } from './nav.js';

const composer = { contexts: [] };
const fileCache = new Map();
const MAX_MENTIONS = 8;
const PEEK_CONTEXT = 3;
const PEEK_MAX_LINES = 18;

let els = {};
let tick = null;
let mention = null; // { start, items, selected }

const TOOL_LABEL = { Read: 'Read', Grep: 'Searched', Glob: 'Found files', LS: 'Listed', Edit: 'Edited', MultiEdit: 'Edited', Write: 'Wrote', Bash: 'Ran', NotebookEdit: 'Edited', WebFetch: 'Fetched', Task: 'Delegated', TodoWrite: 'Planned' };
const MODE_LABEL = { ask: 'Chat', edit: 'Edit', fix: 'Request changes', review: 'Claude review' };

export function mountChat() {
  const root = $('#chat');
  els.list = h('div', { class: 'chat-list', role: 'log', 'aria-live': 'polite' });
  els.chips = h('div', { class: 'chips' });
  els.input = h('textarea', { class: 'chat-input', rows: '1', placeholder: 'Ask about the changes…  @ to mention a file, paste a screenshot', 'aria-label': 'Message Claude' });
  els.file = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/gif,image/webp', hidden: true, multiple: true });
  els.send = h('button', { class: 'send-btn', 'aria-label': 'Send', title: `Send (Enter)`, onclick: send }, icon('send'));
  els.stop = h('button', { class: 'stop-btn', 'aria-label': 'Stop Claude', title: 'Stop', onclick: stop }, icon('stop'));
  els.status = h('div', { class: 'run-status', hidden: true });
  els.mention = h('div', { class: 'mention-menu', hidden: true, role: 'listbox' });
  const box = h('div', { class: 'composer' }, els.mention, els.chips, els.input,
    h('div', { class: 'composer-foot' },
      h('button', { class: 'icon-btn', title: 'Attach a screenshot', 'aria-label': 'Attach image', onclick: () => els.file.click() }, icon('image')),
      h('button', { class: 'icon-btn', title: 'Mention a file (@)', 'aria-label': 'Mention a file', onclick: () => insertAt() }, icon('at')),
      h('span', { class: 'grow' }), els.stop, els.send),
    els.file);
  root.replaceChildren(
    h('div', { class: 'chat-head' },
      h('span', { class: 'claude-mark' }, icon('sparkle')), h('b', {}, 'Claude'),
      h('span', { class: 'chat-model', id: 'chat-model' }),
      h('span', { class: 'grow' }),
      h('button', { class: 'icon-btn', title: 'New chat', 'aria-label': 'New chat', onclick: resetChat }, icon('plus'))),
    els.list, els.status, box);

  els.input.addEventListener('input', onInput);
  els.input.addEventListener('keydown', onKeyDown);
  els.input.addEventListener('paste', onPaste);
  box.addEventListener('dragover', (e) => { e.preventDefault(); box.classList.add('drop'); });
  box.addEventListener('dragleave', () => box.classList.remove('drop'));
  box.addEventListener('drop', onDrop);
  els.file.addEventListener('change', () => { [...els.file.files].forEach(uploadImage); els.file.value = ''; });
  els.list.addEventListener('mouseover', onLinkHover);
  els.list.addEventListener('mouseout', (e) => { if (e.target.closest('a, .codelink')) hidePopoverSoon(); });
  els.list.addEventListener('click', onListClick);
  renderChips();
  renderMessages();
  renderRun();
}

on('review', renderMessages);
on('run', renderRun);
on('info', () => { const m = $('#chat-model'); if (m) m.textContent = state.info?.model || ''; });
on('message', (msg) => {
  const i = state.review.chat.findIndex((m) => m.id === msg.id);
  if (i >= 0) state.review.chat[i] = msg;
  else state.review.chat.push(msg);
  const existing = els.list.querySelector(`[data-msg="${msg.id}"]`);
  const stick = nearBottom();
  if (existing) existing.replaceWith(messageView(msg));
  else renderMessages();
  if (stick) scrollToBottom();
});

/* ---------- messages ---------- */

function nearBottom() {
  return els.list.scrollHeight - els.list.scrollTop - els.list.clientHeight < 80;
}

function scrollToBottom() {
  els.list.scrollTop = els.list.scrollHeight;
}

function renderMessages() {
  if (!els.list) return;
  const chat = state.review.chat || [];
  const stick = nearBottom() || !els.list.children.length;
  els.list.replaceChildren(...(chat.length ? chat.map(messageView) : [intro()]));
  if (stick) scrollToBottom();
}

function intro() {
  const ask = (text) => startChat({ text, contexts: [] });
  return h('div', { class: 'chat-intro' },
    h('div', { class: 'intro-mark' }, icon('sparkle')),
    h('h3', {}, 'Review with Claude'),
    h('p', { class: 'muted' }, 'Claude sees your local diff. Select code and press ', h('kbd', {}, kbd('Mod+I')), ' to ask about it, or comment on lines and request changes.'),
    h('div', { class: 'suggestions' },
      h('button', { onclick: () => ask('Summarize these changes in a few bullets. Link the key lines.') }, 'Summarize the changes'),
      h('button', { onclick: () => ask('What could break in production with these changes? Link the risky lines.') }, 'What could break?'),
      h('button', { onclick: () => import('./main.js').then((m) => m.runClaudeReview()) }, icon('sparkle'), 'Review and leave comments')));
}

function messageView(m) {
  if (m.role === 'user') {
    return h('div', { class: 'msg user', dataset: { msg: m.id } },
      h('div', { class: 'msg-head' }, h('span', { class: 'avatar you' }, 'Y'), h('b', {}, 'You'),
        m.mode && m.mode !== 'ask' ? h('span', { class: `mode-tag ${m.mode}` }, MODE_LABEL[m.mode]) : null,
        h('span', { class: 'muted small' }, timeAgo(m.createdAt))),
      m.contexts?.length ? h('div', { class: 'chips static' }, m.contexts.map((c) => chip(c, false))) : null,
      m.text ? h('div', { class: 'msg-text' }, m.text) : null);
  }
  const streaming = m.status === 'streaming';
  const view = h('div', { class: `msg assistant${streaming ? ' streaming' : ''}`, dataset: { msg: m.id } },
    h('div', { class: 'msg-head' }, h('span', { class: 'avatar claude' }, icon('sparkle')), h('b', {}, 'Claude'),
      streaming ? h('span', { class: 'dots', 'aria-label': 'Claude is working' }, h('i'), h('i'), h('i')) : null,
      m.status === 'stopped' ? h('span', { class: 'pill' }, 'Stopped') : null,
      m.costUsd ? h('span', { class: 'muted small', title: 'Cost of this run' }, `$${m.costUsd.toFixed(3)}`) : null),
    (m.parts || []).map((p, index) => (p.kind === 'rule' ? ruleView(p, m.id, index) : partView(p))),
    m.error ? h('div', { class: 'msg-error' }, m.error) : null,
    !streaming && !m.parts?.length && !m.error ? h('div', { class: 'muted small' }, 'No reply.') : null);
  linkifyCode(view);
  return view;
}

function partView(p) {
  if (p.kind === 'text') return h('div', { class: 'md', html: p.html || '' });
  const label = TOOL_LABEL[p.tool] || p.tool;
  const edited = ['Edit', 'MultiEdit', 'Write'].includes(p.tool);
  const target = p.path
    ? h('button', { class: 'tool-path', onclick: () => (edited && changedFile(p.path) ? openDiff(p.path) : openPath(p.path)) }, p.path)
    : h('span', { class: 'tool-detail' }, p.detail || '');
  return h('div', { class: `tool ${edited ? 'edit' : ''}` }, icon(edited ? 'edit' : p.tool === 'Bash' ? 'keyboard' : p.tool === 'Grep' ? 'search' : 'file'), h('span', { class: 'tool-name' }, label), target);
}

// ruleView shows an edit Claude proposes to a rule file under ~/.claude. Nothing changes until Apply.
function ruleView(p, msgId, index) {
  const applied = p.state === 'applied';
  const apply = async () => {
    try {
      await api(`/api/chat/${msgId}/parts/${index}/apply`, { method: 'POST' });
      toast(`Updated ${p.file}`, 'ok');
    } catch (err) {
      toast(err.message, 'error');
    }
  };
  return h('div', { class: `rule-edit${applied ? ' applied' : ''}` },
    h('div', { class: 'rule-head' }, icon('edit'), h('b', {}, p.file), h('span', { class: 'grow' }),
      applied ? h('span', { class: 'pill ok' }, icon('check'), 'Applied') : h('button', { class: 'btn sm primary', onclick: apply }, 'Apply')),
    p.find ? h('pre', { class: 'rule-text del', 'aria-label': 'Text to replace' }, p.find) : null,
    h('pre', { class: 'rule-text add', 'aria-label': p.find ? 'New text' : 'Text to append' }, p.replace));
}

// linkifyCode makes `path/File.java:12` code spans clickable when the path is in the repo.
function linkifyCode(root) {
  root.querySelectorAll('.md code').forEach((code) => {
    if (code.closest('pre')) return;
    const m = code.textContent.match(/^([\w./@-]+\.[\w]+)(?::(\d+)(?:-(\d+))?)?$/);
    if (!m) return;
    const path = resolvePath(m[1]);
    if (!path) return;
    code.classList.add('codelink');
    code.dataset.href = `${path}${m[2] ? `#L${m[2]}${m[3] ? `-L${m[3]}` : ''}` : ''}`;
  });
}

function onListClick(e) {
  const code = e.target.closest('.codelink');
  if (code) {
    const link = parseCodeHref(code.dataset.href);
    if (link) openCodeLink(link);
  }
}

/* ---------- link peek ---------- */

async function fileLines(path) {
  if (!fileCache.has(path)) fileCache.set(path, api(`/api/file?${qs({ path })}`).then((r) => r.lines).catch(() => null));
  return fileCache.get(path);
}

on('worktree', () => fileCache.clear());

async function onLinkHover(e) {
  const el = e.target.closest('.md a[href], .codelink');
  if (!el) return;
  const link = parseCodeHref(el.getAttribute('href') || el.dataset.href);
  const path = link && resolvePath(link.path);
  if (!path) return;
  const lines = await fileLines(path);
  if (!lines || !el.matches(':hover')) return;
  const start = Math.max(1, (link.start || 1) - PEEK_CONTEXT);
  const end = Math.min(lines.length, Math.max(link.end || 1, link.start || 1) + PEEK_CONTEXT, start + PEEK_MAX_LINES - 1);
  const rows = [];
  for (let n = start; n <= end; n++) {
    const hit = link.start && n >= link.start && n <= link.end;
    rows.push(h('div', { class: `peek-row${hit ? ' hit' : ''}` }, h('span', { class: 'g' }, n), h('span', { class: 'c', html: lines[n - 1] })));
  }
  popover(el.getBoundingClientRect(), h('div', { class: 'peek' },
    h('button', { class: 'peek-head', onclick: () => { hidePopover(); openPath(path, link.start, { endLine: link.end }); } }, icon('file'), h('b', {}, basename(path)), h('span', { class: 'muted' }, dirname(path)), link.start ? h('span', { class: 'muted' }, `:${link.start}${link.end > link.start ? `–${link.end}` : ''}`) : null),
    h('div', { class: 'peek-code' }, rows)), { className: 'wide' });
}

/* ---------- context chips ---------- */

function chipLabel(c) {
  const name = c.path ? basename(c.path) : '';
  switch (c.kind) {
    case 'selection': return `${name}:${c.start}${c.end > c.start ? `–${c.end}` : ''}${c.ref ? ' (base)' : ''}`;
    case 'diff': return `${name} · diff`;
    case 'thread': return `Thread · ${name}:${c.end || c.start}`;
    case 'image': return 'Screenshot';
    default: return name;
  }
}

const CHIP_ICON = { selection: 'list', file: 'file', diff: 'diff', thread: 'comment', image: 'image' };

function chip(c, removable) {
  const open = () => {
    if (c.kind === 'selection') openPath(c.path, c.start, { endLine: c.end, ref: c.ref });
    else if (c.kind === 'diff') openDiff(c.path);
    else if (c.kind === 'file') openPath(c.path);
    else if (c.kind === 'thread') {
      const t = state.review.threads.find((x) => x.id === c.threadId);
      if (t) openThread(t);
    } else if (c.kind === 'image') window.open(`/api/attachments/${c.image}`, '_blank', 'noopener');
  };
  return h('span', { class: `chip ${c.kind}`, title: c.path || '' },
    c.kind === 'image' ? h('img', { src: `/api/attachments/${c.image}`, alt: '' }) : icon(CHIP_ICON[c.kind] || 'file'),
    h('button', { class: 'chip-label', onclick: open }, chipLabel(c)),
    removable ? h('button', { class: 'chip-x', 'aria-label': `Remove ${chipLabel(c)}`, onclick: () => { composer.contexts = composer.contexts.filter((x) => x !== c); renderChips(); } }, icon('x')) : null);
}

function renderChips() {
  els.chips.replaceChildren(...composer.contexts.map((c) => chip(c, true)));
  els.chips.hidden = !composer.contexts.length;
}

const sameContext = (a, b) => a.kind === b.kind && a.path === b.path && a.start === b.start && a.end === b.end && a.threadId === b.threadId && a.image === b.image && a.ref === b.ref;

export function addContext(c) {
  if (!composer.contexts.some((x) => sameContext(x, c))) composer.contexts.push(c);
  renderChips();
}

export function focusComposer() {
  document.body.classList.remove('chat-hidden');
  els.input?.focus();
}

/* ---------- sending ---------- */

export async function startChat({ text, contexts }) {
  try {
    await api('/api/chat', { method: 'POST', body: { text, contexts, ...compareParams() } });
    return true;
  } catch (err) {
    toast(err.message, 'error');
    return false;
  }
}

async function send() {
  const text = els.input.value.trim();
  if (!text && !composer.contexts.length) return;
  if (state.run.running) return toast('Claude is still working. Stop it first or wait.');
  const ok = await startChat({ text, contexts: composer.contexts });
  if (!ok) return;
  els.input.value = '';
  composer.contexts = [];
  renderChips();
  autosize();
  scrollToBottom();
}

async function stop() {
  try { await api('/api/chat/stop', { method: 'POST', body: {} }); } catch (err) { toast(err.message, 'error'); }
}

function resetChat() {
  if (!state.review.chat.length) return;
  modal({
    title: 'Start a new chat?',
    body: h('p', {}, 'This clears the conversation and starts a fresh Claude session. Review threads stay.'),
    actions: [{ label: 'Cancel' }, { label: 'New chat', primary: true, run: async () => { try { await api('/api/chat/reset', { method: 'POST', body: {} }); } catch (err) { toast(err.message, 'error'); return false; } } }],
  });
}

function renderRun() {
  if (!els.status) return;
  const run = state.run;
  els.send.hidden = run.running;
  els.stop.hidden = !run.running;
  els.status.hidden = !run.running;
  clearInterval(tick);
  if (!run.running) return;
  const update = () => {
    const s = Math.round((Date.now() - new Date(run.startedAt).getTime()) / 1000);
    els.status.replaceChildren(h('span', { class: 'spinner' }), `${MODE_LABEL[run.mode] || 'Working'} · ${s}s`, h('span', { class: 'grow' }), h('button', { class: 'link-btn', onclick: stop }, 'Stop'));
  };
  update();
  tick = setInterval(update, 1000);
}

/* ---------- input, mentions, images ---------- */

function autosize() {
  els.input.style.height = 'auto';
  els.input.style.height = `${Math.min(els.input.scrollHeight, 220)}px`;
}

function onInput() {
  autosize();
  const before = els.input.value.slice(0, els.input.selectionStart);
  const m = before.match(/(^|\s)@([\w./-]*)$/);
  if (!m) return closeMention();
  const query = m[2];
  if (!filesLoadDone) return void filesLoaded.then(onInput);
  const items = (query
    ? state.files.map((p) => ({ p, m: fuzzy(query, p) })).filter((x) => x.m).sort((a, b) => b.m.score - a.m.score)
    : state.recent.filter((p) => state.fileSet.has(p)).map((p) => ({ p, m: { idx: [] } })))
    .slice(0, MAX_MENTIONS);
  mention = { start: before.length - query.length - 1, items, selected: 0 };
  renderMention();
}

function renderMention() {
  if (!mention?.items.length) return closeMention();
  els.mention.hidden = false;
  els.mention.replaceChildren(...mention.items.map(({ p, m }, i) => h('div', {
    class: `mention-item${i === mention.selected ? ' sel' : ''}`, role: 'option',
    onmousedown: (e) => { e.preventDefault(); chooseMention(i); },
  }, icon('file'), h('span', {}, markedName(p, m.idx)), h('span', { class: 'muted' }, dirname(p)))));
}

function closeMention() {
  mention = null;
  els.mention.hidden = true;
}

function chooseMention(i) {
  const { p } = mention.items[i];
  const v = els.input.value;
  els.input.value = v.slice(0, mention.start) + v.slice(els.input.selectionStart);
  els.input.setSelectionRange(mention.start, mention.start);
  addContext(changedFile(p) ? { kind: 'diff', path: p } : { kind: 'file', path: p });
  closeMention();
  autosize();
}

function insertAt() {
  els.input.focus();
  const pos = els.input.selectionStart;
  const v = els.input.value;
  const pre = pos > 0 && !/\s$/.test(v.slice(0, pos)) ? ' @' : '@';
  els.input.value = v.slice(0, pos) + pre + v.slice(pos);
  els.input.setSelectionRange(pos + pre.length, pos + pre.length);
  onInput();
}

function onKeyDown(e) {
  e.stopPropagation();
  if (mention) {
    if (e.key === 'ArrowDown') { e.preventDefault(); mention.selected = (mention.selected + 1) % mention.items.length; return renderMention(); }
    if (e.key === 'ArrowUp') { e.preventDefault(); mention.selected = (mention.selected + mention.items.length - 1) % mention.items.length; return renderMention(); }
    if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); return chooseMention(mention.selected); }
    if (e.key === 'Escape') { e.preventDefault(); return closeMention(); }
  }
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    send();
  }
  if (e.key === 'Escape') els.input.blur();
}

function onPaste(e) {
  const images = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith('image/'));
  if (!images.length) return;
  e.preventDefault();
  images.forEach(uploadImage);
}

function onDrop(e) {
  e.preventDefault();
  e.currentTarget.classList.remove('drop');
  const path = e.dataTransfer.getData('text/x-lreview-path');
  if (path) {
    addContext(changedFile(path) ? { kind: 'diff', path } : { kind: 'file', path });
    return;
  }
  [...e.dataTransfer.files].filter((f) => f.type.startsWith('image/')).forEach(uploadImage);
}

async function uploadImage(file) {
  try {
    const { image } = await api('/api/attachments', { method: 'POST', raw: file, contentType: file.type });
    addContext({ kind: 'image', image });
  } catch (err) {
    toast(err.message, 'error');
  }
}
