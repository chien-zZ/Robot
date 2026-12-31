import { button, element as el } from './ui.js';

function placeRowMenu(trigger, menu) {
  const win = trigger.ownerDocument?.defaultView ?? globalThis.window;
  const rect = trigger.getBoundingClientRect();
  const viewW = win?.innerWidth || 1280;
  const viewH = win?.innerHeight || 720;
  const gap = 6;
  const margin = 12;
  const width = Math.max(menu.offsetWidth || 156, 156);
  const height = menu.offsetHeight || 110;
  const openAbove = viewH - rect.bottom - margin < height + gap && rect.top - margin > height + gap;
  menu.style.top = openAbove ? 'auto' : `${Math.round(rect.bottom + gap)}px`;
  menu.style.bottom = openAbove ? `${Math.round(viewH - rect.top + gap)}px` : 'auto';
  const left = Math.min(Math.max(margin, rect.right - width), Math.max(margin, viewW - width - margin));
  menu.style.left = `${Math.round(left)}px`;
}

function bindMenuListeners(doc, win, trigger, menu, items, close) {
  const onPointerDown = event => {
    if (!menu.contains(event.target) && !trigger.contains(event.target)) close();
  };
  const onKeyDown = event => {
    if (event.key === 'Escape') {
      event.preventDefault();
      close({ restoreFocus: true });
    } else if (event.key === 'Tab') {
      close();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const idx = items.indexOf(doc.activeElement);
      const step = event.key === 'ArrowDown' ? 1 : -1;
      items[(idx + step + items.length) % items.length].focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      items[0].focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      items[items.length - 1].focus();
    }
  };
  const onDismiss = () => close();
  doc.addEventListener('pointerdown', onPointerDown);
  menu.addEventListener('keydown', onKeyDown);
  win?.addEventListener('resize', onDismiss);
  win?.addEventListener('scroll', onDismiss, true);
  win?.addEventListener('hashchange', onDismiss);
  return () => {
    doc.removeEventListener('pointerdown', onPointerDown);
    menu.removeEventListener('keydown', onKeyDown);
    win?.removeEventListener('resize', onDismiss);
    win?.removeEventListener('scroll', onDismiss, true);
    win?.removeEventListener('hashchange', onDismiss);
  };
}

function buildMenuItems(user, trigger, handlers, { full = false, isSelf = false, close, isFresh }) {
  const makeItem = (label, action, fn, cls = 'accounts-menu-item') => {
    const btn = button(label, () => {
      close();
      if (isFresh()) fn(user, trigger);
    }, cls);
    btn.setAttribute('role', 'menuitem');
    btn.dataset.action = action;
    btn.dataset.userId = user.id;
    return btn;
  };
  const disabling = user.status !== 'disabled';
  const items = [];
  if (full) {
    items.push(
      makeItem('查看历史', 'history', handlers.onHistory),
      makeItem(user.role === 'admin' ? '改为普通用户' : '设为管理员', 'role', handlers.onRole),
    );
  }
  items.push(makeItem('重置密码', 'reset-password', handlers.onReset));
  if (!isSelf && user.sessionCount > 0 && handlers.onSignOut) {
    items.push(makeItem('强制退出会话', 'sign-out', handlers.onSignOut, 'accounts-menu-item is-danger'));
  }
  items.push(
    makeItem(
      disabling ? '停用账号' : '启用账号',
      'status',
      handlers.onStatus,
      disabling ? 'accounts-menu-item is-danger' : 'accounts-menu-item',
    ),
  );
  return items;
}

export function createRowMenuController(ui) {
  let openState = null;
  const isFresh = () => (ui?.fresh ? ui.fresh() : true);
  function close({ restoreFocus = false } = {}) {
    if (!openState) return;
    const { trigger, menu, cleanup } = openState;
    openState = null;
    cleanup();
    menu.remove();
    trigger.setAttribute('aria-expanded', 'false');
    if (restoreFocus && trigger.isConnected && !trigger.disabled) trigger.focus();
  }
  function open(trigger, user, handlers, { full = false, isSelf = false } = {}) {
    if (!isFresh() || trigger.disabled) return close();
    if (openState?.trigger === trigger) return close({ restoreFocus: true });
    close();
    const doc = trigger.ownerDocument;
    const win = doc.defaultView ?? globalThis.window;
    const menu = el('div', null, 'accounts-row-menu');
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', `${user.email} 的操作菜单`);
    menu.dataset.userId = user.id;
    menu.dataset.menuMode = full ? 'full' : 'overflow';

    const items = buildMenuItems(user, trigger, handlers, { full, isSelf, close, isFresh });
    menu.append(...items);
    doc.body.append(menu);
    trigger.setAttribute('aria-expanded', 'true');
    placeRowMenu(trigger, menu);
    items[0].focus();
    openState = { trigger, menu, cleanup: bindMenuListeners(doc, win, trigger, menu, items, close) };
  }
  return { open, close };
}
