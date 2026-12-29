let sequence = 0;

export function icon(path, className, size = 16) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');
  const stroke = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  stroke.setAttribute('d', path);
  stroke.setAttribute('stroke', 'currentColor');
  stroke.setAttribute('stroke-width', '1.75');
  stroke.setAttribute('stroke-linecap', 'round');
  stroke.setAttribute('stroke-linejoin', 'round');
  svg.append(stroke);
  const wrap = document.createElement('span');
  wrap.className = className;
  wrap.setAttribute('aria-hidden', 'true');
  wrap.append(svg);
  return wrap;
}

function placePopover(trigger, popover) {
  const win = trigger.ownerDocument?.defaultView ?? globalThis.window;
  const rect = trigger.getBoundingClientRect();
  const viewH = win?.innerHeight || 720;
  const viewW = win?.innerWidth || 1280;
  const gap = 6;
  const margin = 12;
  popover.style.minWidth = `${Math.max(rect.width, 112)}px`;
  popover.style.maxWidth = `${Math.max(160, viewW - margin * 2)}px`;
  const menuHeight = Math.min(popover.scrollHeight || 220, 288);
  const spaceBelow = viewH - rect.bottom - margin;
  const spaceAbove = rect.top - margin;
  const openAbove = spaceBelow < menuHeight + gap && spaceAbove > spaceBelow;
  popover.dataset.side = openAbove ? 'top' : 'bottom';
  popover.style.top = openAbove ? 'auto' : `${Math.round(rect.bottom + gap)}px`;
  popover.style.bottom = openAbove ? `${Math.round(viewH - rect.top + gap)}px` : 'auto';
  const width = Math.max(rect.width, popover.offsetWidth || rect.width);
  const left = Math.min(Math.max(margin, rect.left), Math.max(margin, viewW - width - margin));
  popover.style.left = `${Math.round(left)}px`;
}

function dispatchChange(select) {
  const EventCtor = select.ownerDocument?.defaultView?.Event ?? globalThis.Event;
  select.dispatchEvent(new EventCtor('change', { bubbles: true }));
}

function buildOptions(select, popover, id, onPick, guardStationaryPointer) {
  const nodes = [];
  for (const [index, opt] of [...select.options].entries()) {
    const item = document.createElement('div');
    item.id = `${id}-opt-${index}`;
    item.className = 'select-option';
    item.setAttribute('role', 'option');
    item.dataset.value = opt.value;
    item.setAttribute('aria-selected', String(opt.selected));
    if (opt.disabled) item.setAttribute('aria-disabled', 'true');
    const text = document.createElement('span');
    text.textContent = opt.textContent;
    item.append(text, icon('M3.5 8.5 6.5 11.5 12.5 5', 'select-check', 15));
    if (guardStationaryPointer) {
      item.addEventListener('pointermove', event => {
        onPick.pointerMove(item, event);
      });
    } else {
      item.addEventListener('pointerenter', () => {
        if (!opt.disabled) onPick.highlight(item);
      });
    }
    item.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      if (!opt.disabled) onPick.choose(opt.value);
    });
    nodes.push(item);
  }
  popover.replaceChildren(...nodes);
  return nodes;
}

function createPointerGuard(popover, onMove) {
  let last = null;
  return {
    reset() { last = null; },
    track(event) {
      if (event.pointerType === 'touch') return;
      last = { x: event.clientX, y: event.clientY };
    },
    move(item, event) {
      if (event.pointerType === 'touch') return;
      if (last && event.clientX === last.x && event.clientY === last.y) return;
      last = { x: event.clientX, y: event.clientY };
      delete popover.dataset.input;
      onMove(item);
    },
  };
}

function createState(select, box, trigger, popover, valueNode, id, guardStationaryPointer) {
  let items = [];
  let active = null;
  let searchBuffer = '';
  let searchTimer;

  const isOpen = () => !popover.hidden;
  const highlight = item => {
    for (const node of items) node.removeAttribute('data-active');
    active = item;
    if (!item) {
      trigger.removeAttribute('aria-activedescendant');
      return;
    }
    item.dataset.active = 'true';
    trigger.setAttribute('aria-activedescendant', item.id);
    item.scrollIntoView?.({ block: 'nearest' });
  };

  const sync = () => {
    trigger.disabled = select.disabled;
    const selected = select.selectedOptions[0] ?? select.options[0];
    valueNode.textContent = selected ? selected.textContent : '';
    for (const node of items) {
      node.setAttribute('aria-selected', String(node.dataset.value === select.value));
    }
    if (select.disabled && isOpen()) close(false);
  };

  const pointerGuard = guardStationaryPointer
    ? createPointerGuard(popover, item => {
      if (item !== active && item.getAttribute('aria-disabled') !== 'true') highlight(item);
    })
    : null;
  if (pointerGuard) popover.addEventListener('pointerleave', () => pointerGuard.reset());

  const close = restoreFocus => {
    if (!isOpen()) return;
    popover.hidden = true;
    if (pointerGuard) {
      pointerGuard.reset();
      delete popover.dataset.input;
    }
    trigger.setAttribute('aria-expanded', 'false');
    highlight(null);
    state.onClose();
    if (restoreFocus) trigger.focus();
  };

  const choose = value => {
    const changed = select.value !== value;
    select.value = value;
    close(true);
    sync();
    if (changed) dispatchChange(select);
  };

  const rebuild = () => {
    const handlers = pointerGuard
      ? { pointerMove: pointerGuard.move, choose }
      : { highlight, choose };
    items = buildOptions(select, popover, id, handlers, guardStationaryPointer);
    sync();
  };

  const state = {
    box, select, trigger, popover, guardStationaryPointer,
    isOpen, sync, rebuild, close,
    trackPointer: event => pointerGuard?.track(event),
    onOpen() {},
    onClose() {},
    open(input = 'pointer') {
      if (select.disabled || isOpen()) return;
      rebuild();
      if (pointerGuard) {
        pointerGuard.reset();
        if (input === 'keyboard') popover.dataset.input = 'keyboard';
        else delete popover.dataset.input;
      }
      popover.hidden = false;
      trigger.setAttribute('aria-expanded', 'true');
      placePopover(trigger, popover);
      const current = items.find(node => node.getAttribute('aria-selected') === 'true'
        && node.getAttribute('aria-disabled') !== 'true')
        ?? items.find(node => node.getAttribute('aria-disabled') !== 'true');
      highlight(current ?? null);
      state.onOpen();
    },
    move(step) {
      const enabled = items.filter(node => node.getAttribute('aria-disabled') !== 'true');
      if (!enabled.length) return;
      if (pointerGuard) popover.dataset.input = 'keyboard';
      if (step === 'first') return highlight(enabled[0]);
      if (step === 'last') return highlight(enabled[enabled.length - 1]);
      const idx = enabled.indexOf(active);
      const next = idx === -1 ? 0 : Math.min(enabled.length - 1, Math.max(0, idx + step));
      highlight(enabled[next]);
    },
    commitActive() {
      if (active && active.getAttribute('aria-disabled') !== 'true') choose(active.dataset.value);
      else close(true);
    },
    findByChar(key) {
      clearTimeout(searchTimer);
      searchBuffer += key.toLocaleLowerCase();
      searchTimer = setTimeout(() => { searchBuffer = ''; }, 500);
      const enabled = items.filter(node => node.getAttribute('aria-disabled') !== 'true');
      const hit = enabled.find(node => node.textContent.trim().toLocaleLowerCase().startsWith(searchBuffer));
      if (!hit) return;
      if (isOpen()) {
        if (pointerGuard) popover.dataset.input = 'keyboard';
        highlight(hit);
      } else if (select.value !== hit.dataset.value) {
        select.value = hit.dataset.value;
        sync();
        dispatchChange(select);
      }
    },
  };
  return state;
}

function bindEvents(state) {
  const { select, trigger, popover, sync, close, open, move, commitActive, findByChar } = state;
  const win = select.ownerDocument?.defaultView ?? globalThis.window;
  const onDocPointer = event => {
    if (!state.box.contains(event.target)) close(false);
  };
  const onDocPointerMove = event => state.trackPointer(event);
  const onViewportChange = event => {
    if (event.type === 'scroll' && popover.contains(event.target)) return;
    if (state.isOpen()) placePopover(trigger, popover);
  };
  state.onOpen = () => {
    document.addEventListener('pointerdown', onDocPointer);
    if (state.guardStationaryPointer) document.addEventListener('pointermove', onDocPointerMove);
    win?.addEventListener('resize', onViewportChange);
    win?.addEventListener('scroll', onViewportChange, true);
  };
  state.onClose = () => {
    document.removeEventListener('pointerdown', onDocPointer);
    if (state.guardStationaryPointer) document.removeEventListener('pointermove', onDocPointerMove);
    win?.removeEventListener('resize', onViewportChange);
    win?.removeEventListener('scroll', onViewportChange, true);
  };
  trigger.addEventListener('click', event => {
    event.preventDefault();
    if (!select.disabled) (state.isOpen() ? close(false) : open());
  });
  trigger.addEventListener('keydown', event => {
    if (select.disabled) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!state.isOpen()) open('keyboard');
      else move(event.key === 'ArrowDown' ? 1 : -1);
    } else if (event.key === 'Home' || event.key === 'End') {
      if (!state.isOpen()) return;
      event.preventDefault();
      move(event.key === 'Home' ? 'first' : 'last');
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      if (state.isOpen()) commitActive();
      else open('keyboard');
    } else if (event.key === 'Escape' && state.isOpen()) {
      event.preventDefault();
      close(true);
    } else if (event.key === 'Tab' && state.isOpen()) {
      close(false);
    } else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      findByChar(event.key);
    }
  });
  select.addEventListener('change', sync);
}

/** Wrap a native select element with a custom accessible dropdown control. */
export function enhanceSelect(select, { guardStationaryPointer = false } = {}) {
  const id = `ui-select-${++sequence}`;
  const box = document.createElement('div');
  box.className = 'select-box';
  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'select-trigger';
  trigger.setAttribute('role', 'combobox');
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.setAttribute('aria-controls', `${id}-menu`);

  const valueNode = document.createElement('span');
  valueNode.id = `${id}-value`;
  valueNode.className = 'select-value';
  trigger.append(valueNode, icon('M4 6l4 4 4-4', 'select-chevron'));

  const ariaLabel = select.getAttribute('aria-label');
  if (ariaLabel) {
    const sr = document.createElement('span');
    sr.id = `${id}-label`;
    sr.className = 'sr-only';
    sr.textContent = ariaLabel;
    trigger.setAttribute('aria-labelledby', `${sr.id} ${valueNode.id}`);
    box.append(sr);
  }

  const popover = document.createElement('div');
  popover.id = `${id}-menu`;
  popover.className = 'select-popover';
  popover.setAttribute('role', 'listbox');
  popover.hidden = true;
  if (ariaLabel) popover.setAttribute('aria-label', ariaLabel);

  if (select.parentElement) select.parentElement.insertBefore(box, select);
  select.classList.add('select-native');
  select.tabIndex = -1;
  select.setAttribute('aria-hidden', 'true');
  box.append(trigger, select, popover);

  const state = createState(select, box, trigger, popover, valueNode, id, guardStationaryPointer);
  bindEvents(state);
  state.rebuild();

  const Observer = select.ownerDocument?.defaultView?.MutationObserver ?? globalThis.MutationObserver;
  if (Observer) {
    new Observer(() => state.rebuild()).observe(select, {
      attributes: true, attributeFilter: ['disabled'], childList: true, subtree: true,
    });
  }
  return box;
}
