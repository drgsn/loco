// Overlays: toasts, modals, quick-pick lists, and hover popovers.
import { h, icon, debounce, ltr } from './util.js';

export function toast(message, kind = 'info') {
  let stack = document.getElementById('toasts');
  if (!stack) stack = document.body.appendChild(h('div', { id: 'toasts', role: 'status' }));
  const el = h('div', { class: `toast ${kind}` }, message);
  stack.append(el);
  setTimeout(() => el.classList.add('out'), kind === 'error' ? 6000 : 3000);
  setTimeout(() => el.remove(), kind === 'error' ? 6400 : 3400);
}

let openOverlay = null;

export function closeOverlay() {
  if (openOverlay) openOverlay.close();
}

function overlay(dialog, { onClose, anchorTop = false } = {}) {
  closeOverlay();
  hidePopover();
  const backdrop = h('div', { class: `backdrop${anchorTop ? ' top' : ''}` }, dialog);
  const previousFocus = document.activeElement;
  const close = () => {
    backdrop.remove();
    document.removeEventListener('keydown', onKey, true);
    openOverlay = null;
    onClose?.();
    previousFocus?.focus?.({ preventScroll: true });
  };
  const onKey = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
  };
  backdrop.addEventListener('mousedown', (e) => { if (e.target === backdrop) close(); });
  document.addEventListener('keydown', onKey, true);
  document.body.append(backdrop);
  openOverlay = { close };
  return close;
}

export function modal({ title, body, actions = [], width = 520 }) {
  let close;
  const buttons = actions.map((a) => {
    // The button stays off while run is pending, so a double click sends one request.
    const btn = h('button', {
      class: `btn ${a.primary ? 'primary' : ''} ${a.danger ? 'danger' : ''}`, disabled: a.disabled,
      onclick: async () => {
        btn.disabled = true;
        const ok = (await a.run?.()) !== false;
        if (ok) close();
        else btn.disabled = !!a.disabled;
      },
    }, a.label);
    return btn;
  });
  const dialog = h('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': title, style: `width:min(${width}px, calc(100vw - 32px))` },
    h('div', { class: 'modal-head' }, h('h2', {}, title), h('button', { class: 'icon-btn', 'aria-label': 'Close', onclick: () => close() }, icon('x'))),
    h('div', { class: 'modal-body' }, body),
    buttons.length ? h('div', { class: 'modal-foot' }, buttons) : null);
  close = overlay(dialog);
  return close;
}

// quickPick is the IntelliJ-style search popup used by every "Go to" action.
export function quickPick({ title, placeholder, tabs, initialTab, source, onPick, hint }) {
  let items = [];
  let selected = 0;
  let tab = initialTab || tabs?.[0]?.id;
  let seq = 0;
  const input = h('input', { class: 'qp-input', placeholder, spellcheck: 'false', autocomplete: 'off', 'aria-label': title });
  const list = h('div', { class: 'qp-list', role: 'listbox' });
  const tabBar = tabs ? h('div', { class: 'qp-tabs' }, tabs.map((t) => h('button', {
    class: `qp-tab${t.id === tab ? ' on' : ''}`, dataset: { tab: t.id },
    onclick: () => { tab = t.id; refreshTabs(); refresh(); input.focus(); },
  }, t.label))) : null;
  const dialog = h('div', { class: 'quickpick', role: 'dialog', 'aria-label': title },
    h('div', { class: 'qp-head' }, h('span', { class: 'qp-title' }, title), tabBar, hint ? h('span', { class: 'qp-hint' }, hint) : null),
    h('div', { class: 'qp-search' }, icon('search'), input),
    list);
  const close = overlay(dialog, { anchorTop: true });

  function refreshTabs() {
    tabBar?.querySelectorAll('.qp-tab').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
  }

  function render() {
    list.replaceChildren(...(items.length ? items.map((item, i) => h('div', {
      class: `qp-item${i === selected ? ' sel' : ''}`, role: 'option', 'aria-selected': i === selected ? 'true' : 'false',
      onmousemove: () => { if (selected !== i) { selected = i; render(); } },
      onmousedown: (e) => { e.preventDefault(); pick(i); },
    }, item.icon || null, h('span', { class: 'qp-label' }, item.label), item.badge ? h('span', { class: 'qp-badge' }, item.badge) : null,
      h('span', { class: 'qp-detail' }, ltr(item.detail || '')))) : [h('div', { class: 'qp-empty' }, input.value ? 'Nothing found' : 'Start typing…')]));
    list.querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
  }

  let shown = null; // the query and tab that the listed items answer
  async function load() {
    const mine = ++seq;
    const query = { text: input.value, tab };
    let result;
    try {
      result = await source(query.text, query.tab);
    } catch (err) {
      if (mine === seq) {
        items = [];
        shown = query;
        selected = 0;
        render();
        toast(err.message, 'error');
      }
      return;
    }
    if (mine !== seq) return;
    items = result;
    shown = query;
    selected = 0;
    render();
  }
  const refresh = debounce(load, 40);
  const isStale = () => !shown || shown.text !== input.value || shown.tab !== tab;

  function pick(i) {
    const item = items[i];
    if (!item) return;
    close();
    onPick(item, { query: input.value });
  }

  input.addEventListener('input', refresh);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); selected = Math.min(items.length - 1, selected + 1); render(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); selected = Math.max(0, selected - 1); render(); }
    else if (e.key === 'Enter') {
      e.preventDefault();
      // A fast typist presses Enter before the debounced search runs.
      if (isStale()) {
        refresh.cancel();
        load().then(() => pick(selected));
      } else pick(selected);
    }
    else if (e.key === 'Tab' && tabs) {
      e.preventDefault();
      const i = tabs.findIndex((t) => t.id === tab);
      tab = tabs[(i + (e.shiftKey ? tabs.length - 1 : 1)) % tabs.length].id;
      refreshTabs();
      refresh();
    }
  });
  input.focus();
  input.select();
  refresh();
  return close;
}

let popoverEl = null;
let popoverTimer = null;

// popover shows rich content next to an anchor rect. It stays open while the pointer is on it.
export function popover(rect, content, { className = '' } = {}) {
  hidePopover();
  popoverEl = h('div', { class: `popover ${className}` }, content);
  popoverEl.addEventListener('mouseenter', () => clearTimeout(popoverTimer));
  popoverEl.addEventListener('mouseleave', () => hidePopoverSoon());
  document.body.append(popoverEl);
  const pw = popoverEl.offsetWidth;
  const ph = popoverEl.offsetHeight;
  let left = Math.min(rect.left, window.innerWidth - pw - 12);
  let top = rect.bottom + 6;
  if (top + ph > window.innerHeight - 12) top = Math.max(12, rect.top - ph - 6);
  popoverEl.style.left = `${Math.max(12, left)}px`;
  popoverEl.style.top = `${top}px`;
  return popoverEl;
}

export function hidePopoverSoon(ms = 250) {
  clearTimeout(popoverTimer);
  popoverTimer = setTimeout(hidePopover, ms);
}

export function hidePopover() {
  clearTimeout(popoverTimer);
  popoverEl?.remove();
  popoverEl = null;
}
