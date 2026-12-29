let clipboardState = null;
let nextClipId = 0;
const clipboardListeners = new Set();

function notifyClipboard() {
  for (const listener of [...clipboardListeners]) {
    if (listener(clipboardState) === false) clipboardListeners.delete(listener);
  }
}

export function subscribeLibraryClipboard(listener) {
  clipboardListeners.add(listener);
  return () => clipboardListeners.delete(listener);
}

export function itemKey(kind, id) {
  return `${kind}:${id}`;
}

export function getLibraryClipboard() {
  return clipboardState;
}

export function setLibraryClipboard(payload) {
  if (!payload || !Array.isArray(payload.items) || payload.items.length === 0) {
    if (clipboardState !== null) {
      clipboardState = null;
      notifyClipboard();
    }
    return null;
  }
  clipboardState = {
    id: ++nextClipId,
    sourceFolderId: payload.sourceFolderId ?? null,
    sourcePathText: payload.sourcePathText || '根目录',
    items: payload.items.map(item => ({
      kind: item.kind,
      id: item.id,
      parent_id: item.parent_id ?? null,
      name: item.name || '',
    })),
  };
  notifyClipboard();
  return clipboardState;
}

export function clearLibraryClipboard() {
  if (clipboardState === null) return;
  clipboardState = null;
  notifyClipboard();
}

export function consumeLibraryClipboard(clipId) {
  if (!clipId || clipboardState?.id !== clipId) return false;
  clipboardState = null;
  notifyClipboard();
  return true;
}

export function clearLibraryClipboardIfOverlapping(items, expectedClipId = null) {
  if (!clipboardState?.items?.length) return false;
  if (expectedClipId !== null && clipboardState.id !== expectedClipId) return false;
  const keys = new Set(items.map(item => itemKey(item.kind, item.id)));
  if (!clipboardState.items.some(item => keys.has(itemKey(item.kind, item.id)))) return false;
  clipboardState = null;
  notifyClipboard();
  return true;
}

export function isClipboardItem(kind, id) {
  if (!clipboardState) return false;
  return clipboardState.items.some(item => item.kind === kind && item.id === id);
}

export function formatItemSummary(items) {
  let folderCount = 0;
  let docCount = 0;
  for (const item of items) {
    if (item.kind === 'folder') folderCount++;
    else docCount++;
  }
  const parts = [];
  if (folderCount > 0) parts.push(`${folderCount} 个文件夹`);
  if (docCount > 0) parts.push(`${docCount} 份文档`);
  return {
    total: items.length,
    folderCount,
    docCount,
    detail: parts.join('、'),
  };
}

export function computeBlockedTargetIds(folders, items) {
  const selectedIds = new Set(items.filter(item => item.kind === 'folder').map(item => item.id));
  if (selectedIds.size === 0) return selectedIds;
  const children = new Map();
  for (const folder of folders) {
    const parent = folder.parent_id ?? '';
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(folder.id);
  }
  const blocked = new Set(selectedIds);
  const queue = [...selectedIds];
  while (queue.length > 0) {
    const current = queue.shift();
    for (const childId of children.get(current) ?? []) {
      if (!blocked.has(childId)) {
        blocked.add(childId);
        queue.push(childId);
      }
    }
  }
  return blocked;
}

export function createSelectionModel() {
  const selected = new Set();
  let anchorKey = null;

  return {
    size: () => selected.size,
    has: key => selected.has(key),
    anchor: () => anchorKey,
    setAnchor(key) {
      anchorKey = key || null;
    },
    clear() {
      selected.clear();
      anchorKey = null;
    },
    toggle(key) {
      if (selected.has(key)) selected.delete(key);
      else selected.add(key);
      anchorKey = key;
    },
    selectOnly(key) {
      selected.clear();
      if (key) selected.add(key);
      anchorKey = key || null;
    },
    selectRange(orderedKeys, targetKey, additive = false) {
      const targetIndex = orderedKeys.indexOf(targetKey);
      if (targetIndex < 0) return;
      const anchorIndex = anchorKey ? orderedKeys.indexOf(anchorKey) : -1;
      if (anchorIndex < 0) {
        if (!additive) selected.clear();
        selected.add(targetKey);
        anchorKey = targetKey;
        return;
      }
      const start = Math.min(anchorIndex, targetIndex);
      const end = Math.max(anchorIndex, targetIndex);
      if (!additive) selected.clear();
      for (let i = start; i <= end; i++) selected.add(orderedKeys[i]);
    },
    selectAll(orderedKeys) {
      selected.clear();
      for (const key of orderedKeys) selected.add(key);
      anchorKey = orderedKeys.length > 0 ? orderedKeys[0] : null;
    },
    prune(orderedKeys) {
      const visible = new Set(orderedKeys);
      for (const key of [...selected]) {
        if (!visible.has(key)) selected.delete(key);
      }
      if (anchorKey && !visible.has(anchorKey)) anchorKey = null;
    },
    selectedItems(orderedItems) {
      return orderedItems.filter(item => selected.has(item.key));
    },
  };
}

function isEditableElement(node) {
  if (!node || typeof node !== 'object') return false;
  const tag = node.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') {
    const type = (node.type || 'text').toLowerCase();
    return type !== 'checkbox' && type !== 'radio' && type !== 'button' && type !== 'submit';
  }
  if (node.isContentEditable) return true;
  if (typeof node.closest === 'function') {
    if (node.closest('[contenteditable="true"], [role="textbox"], [role="combobox"], [role="listbox"]')) {
      return true;
    }
  }
  return false;
}

export function isLibraryShortcutContext(event, browserPanel) {
  if (!browserPanel?.isConnected) return false;
  if (event.isComposing) return false;
  const doc = browserPanel.ownerDocument;
  if (!doc) return false;
  if (doc.querySelector('dialog[open], .ant-modal-wrap:not([style*="display: none"])')) return false;
  if (doc.querySelector('#shell.nav-open')) return false;
  const active = doc.activeElement;
  if (isEditableElement(event.target) || isEditableElement(active)) return false;
  const detail = doc.querySelector('.kb-detail');
  if (detail && ((active && detail.contains(active)) || (event.target && detail.contains(event.target)))) {
    return false;
  }
  if (active && active !== doc.body && active !== doc.documentElement) {
    const main = doc.querySelector('main.console');
    if (!browserPanel.contains(active) && active !== main) return false;
  }
  return true;
}
