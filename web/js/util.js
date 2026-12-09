// DOM, API, and matching helpers shared by every view.

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

// h builds an element. The "html" attribute is only for server-rendered, already escaped HTML.
export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value == null || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key === 'html') el.innerHTML = value;
    else if (key.startsWith('on')) el.addEventListener(key.slice(2).toLowerCase(), value);
    else if (key === 'dataset') Object.assign(el.dataset, value);
    else el.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat(Infinity)) {
    if (child == null || child === false) continue;
    el.append(child instanceof Node ? child : String(child));
  }
  return el;
}

export async function api(path, { method = 'GET', body, raw, contentType } = {}) {
  const init = { method, headers: {} };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  } else if (raw) {
    init.headers['Content-Type'] = contentType;
    init.body = raw;
  }
  const res = await fetch(path, init);
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { error: text }; }
  if (!res.ok) throw new Error(data?.error || res.statusText);
  return data;
}

export const qs = (params) => new URLSearchParams(Object.entries(params).filter(([, v]) => v != null && v !== '')).toString();

const ICONS = {
  file: '<path d="M9 1.5H4a1 1 0 0 0-1 1v11a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V5.5L9 1.5Z"/><path d="M9 1.5v4h4"/>',
  folder: '<path d="M1.5 4a1 1 0 0 1 1-1h3.6l1.4 1.5h6a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1V4Z"/>',
  chevronDown: '<path d="m4 6 4 4 4-4"/>',
  chevronUp: '<path d="m4 10 4-4 4 4"/>',
  chevronLeft: '<path d="m10 4-4 4 4 4"/>',
  chevronRight: '<path d="m6 4 4 4-4 4"/>',
  comment: '<path d="M2.5 3.5a1 1 0 0 1 1-1h9a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1H7l-3 2.5V11h-.5a1 1 0 0 1-1-1V3.5Z"/>',
  check: '<path d="m3 8.5 3 3 7-7"/>',
  checkCircle: '<circle cx="8" cy="8" r="6.5"/><path d="m5.5 8.2 1.8 1.8 3.4-3.6"/>',
  x: '<path d="m4 4 8 8M12 4l-8 8"/>',
  send: '<path d="M8 13V3M3.5 7.5 8 3l4.5 4.5"/>',
  stop: '<rect x="4" y="4" width="8" height="8" rx="1.5"/>',
  claude: '<path d="M8 1.5v4M8 10.5v4M1.5 8h4M10.5 8h4M3.4 3.4l2.8 2.8M9.8 9.8l2.8 2.8M12.6 3.4 9.8 6.2M6.2 9.8l-2.8 2.8"/>',
  search: '<circle cx="7" cy="7" r="4.5"/><path d="m10.5 10.5 3.5 3.5"/>',
  image: '<rect x="2" y="2.5" width="12" height="11" rx="1.5"/><circle cx="5.8" cy="6.2" r="1.2"/><path d="m2.5 12 3.5-3.5 2.5 2.5 2-2 3 3"/>',
  at: '<circle cx="8" cy="8" r="2.5"/><path d="M10.5 8v1a2 2 0 0 0 4 0V8a6.5 6.5 0 1 0-2.6 5.2"/>',
  branch: '<circle cx="4.5" cy="3.5" r="1.5"/><circle cx="4.5" cy="12.5" r="1.5"/><circle cx="11.5" cy="5" r="1.5"/><path d="M4.5 5v6M11.5 6.5c0 2.5-2 3-4.5 3.5-1.5.3-2.5.8-2.5 1"/>',
  arrowLeft: '<path d="M13 8H3M7 4 3 8l4 4"/>',
  arrowRight: '<path d="M3 8h10M9 4l4 4-4 4"/>',
  eye: '<path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8Z"/><circle cx="8" cy="8" r="2"/>',
  split: '<rect x="1.5" y="2.5" width="13" height="11" rx="1.5"/><path d="M8 2.5v11"/>',
  unified: '<rect x="1.5" y="2.5" width="13" height="11" rx="1.5"/><path d="M4 6h8M4 10h8"/>',
  plus: '<path d="M8 3v10M3 8h10"/>',
  trash: '<path d="M2.5 4h11M6 4V2.5h4V4M4 4l.7 9.5h6.6L12 4"/>',
  edit: '<path d="M10.5 2.5 13.5 5.5 6 13H3v-3l7.5-7.5Z"/>',
  link: '<path d="M7 9a3 3 0 0 0 4.2 0l2-2a3 3 0 0 0-4.2-4.2l-.8.8"/><path d="M9 7a3 3 0 0 0-4.2 0l-2 2A3 3 0 0 0 7 13.2l.8-.8"/>',
  moon: '<path d="M13.5 9.5A6 6 0 0 1 6.5 2.5a6 6 0 1 0 7 7Z"/>',
  keyboard: '<rect x="1.5" y="4" width="13" height="8" rx="1.5"/><path d="M4 6.5h.01M6.5 6.5h.01M9 6.5h.01M11.5 6.5h.01M5 9.5h6"/>',
  refresh: '<path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9M13.5 2.5v3h-3"/>',
  wrap: '<path d="M2 4h12M2 8h9a2 2 0 0 1 0 4H8m1.5-1.5L8 12l1.5 1.5M2 12h3"/>',
  open: '<path d="M9 2.5h4.5V7M13.5 2.5 7.5 8.5M12 9.5v3a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h3"/>',
  diff: '<path d="M5 2v6M2 5h6M9 11.5h5M11 2l-6 12"/>',
  usages: '<circle cx="4" cy="8" r="2"/><path d="M6 8h3m0 0 2-4h3M9 8l2 4h3"/>',
  list: '<path d="M5.5 4h8M5.5 8h8M5.5 12h8M2.5 4h.01M2.5 8h.01M2.5 12h.01"/>',
  structure: '<path d="M3 3h4v3H3zM9 10h4v3H9zM5 6v5.5h4"/>',
  sparkle: '<path d="M8 1.5c.4 3.4 1.6 4.8 5 5.2v.6c-3.4.4-4.6 1.8-5 5.2h-.6C7 9.1 5.6 7.7 2.2 7.3v-.6C5.6 6.3 7 4.9 7.4 1.5H8Z"/>',
};

export function icon(name, cls = '') {
  const span = document.createElement('span');
  span.className = `icon ${cls}`;
  span.innerHTML = `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ''}</svg>`;
  return span;
}

// fuzzy matches query as a subsequence. Word starts, CamelCase humps, runs, and file-name hits score higher.
export function fuzzy(query, text) {
  if (!query) return { score: 0, idx: [] };
  const base = text.lastIndexOf('/') + 1;
  const inName = match(query, text, base);
  if (inName) return { score: inName.score + 25, idx: inName.idx };
  return match(query, text, 0);
}

function match(query, text, from) {
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  const idx = [];
  let score = 0;
  let qi = 0;
  let prev = -2;
  for (let i = from; i < t.length && qi < q.length; i++) {
    if (q[qi] === ' ') { qi++; i--; continue; }
    if (t[i] !== q[qi]) continue;
    let s = 1;
    const c = text[i];
    const p = text[i - 1];
    if (i === prev + 1) s += 4;
    if (i === from || '/._- '.includes(p)) s += 6;
    else if (c >= 'A' && c <= 'Z' && p >= 'a' && p <= 'z') s += 5;
    score += s;
    idx.push(i);
    prev = i;
    qi++;
  }
  if (qi < q.length) return null;
  return { score: score - text.length * 0.01, idx };
}

export function marked(text, idx) {
  const frag = document.createDocumentFragment();
  const set = new Set(idx);
  let run = '';
  let runMarked = false;
  const flush = () => {
    if (!run) return;
    frag.append(runMarked ? h('mark', {}, run) : document.createTextNode(run));
    run = '';
  };
  for (let i = 0; i < text.length; i++) {
    const m = set.has(i);
    if (m !== runMarked) { flush(); runMarked = m; }
    run += text[i];
  }
  flush();
  return frag;
}

export const basename = (p) => p.slice(p.lastIndexOf('/') + 1);
// markedName marks the fuzzy-match indexes of path that fall in its file name.
export const markedName = (path, idx) => {
  const name = basename(path);
  const start = path.length - name.length;
  return marked(name, idx.filter((i) => i >= start).map((i) => i - start));
};
export const dirname = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
// ltr keeps left-to-right text in order inside a direction: rtl box. Those boxes put the ellipsis at the start.
export const ltr = (text) => `\u200e${text}\u200e`;
export const plural = (n, noun) => `${n} ${noun}${n === 1 ? '' : 's'}`;

export function timeAgo(iso) {
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return new Date(iso).toLocaleDateString();
}

const isMac = navigator.platform.includes('Mac');
export const modKey = (e) => (isMac ? e.metaKey : e.ctrlKey);
export const kbd = (combo) => combo.replaceAll('Mod', isMac ? '⌘' : 'Ctrl').replaceAll('Alt', isMac ? '⌥' : 'Alt').replaceAll('Shift', isMac ? '⇧' : 'Shift');

export function inTextInput(el = document.activeElement) {
  return el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable);
}

// parseCodeHref reads "path#L10-L20" style links. It returns null for anything else.
export function parseCodeHref(href) {
  if (!href || /^[a-z]+:/i.test(href) || href.startsWith('//')) return null;
  const m = href.match(/^([^#?]*)(?:#L(\d+)(?:-L?(\d+))?)?$/);
  if (!m || !m[1]) return null;
  let path;
  try { path = decodeURIComponent(m[1].replace(/^\.\//, '').replace(/^\//, '')); } catch { return null; }
  return { path, start: m[2] ? +m[2] : 0, end: m[3] ? +m[3] : (m[2] ? +m[2] : 0) };
}


export function debounce(fn, ms) {
  let t;
  const run = (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
  run.cancel = () => clearTimeout(t);
  return run;
}

export const store = {
  get(key, fallback) {
    try { const v = localStorage.getItem(`lreview.${key}`); return v == null ? fallback : JSON.parse(v); } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(`lreview.${key}`, JSON.stringify(value)); } catch { /* storage off: keep defaults */ }
  },
};
