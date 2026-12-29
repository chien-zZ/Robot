const channelName = 'echo.session.changed';

function openChannel() {
  try {
    return new window.BroadcastChannel(channelName);
  } catch {
    return null;
  }
}

export function notifySessionChange() {
  const channel = openChannel();
  if (channel) {
    channel.postMessage(null);
    channel.close();
    return;
  }
  try {
    localStorage.setItem(channelName, '1');
    localStorage.removeItem(channelName);
  } catch {
    // Tab lifecycle events still trigger fresh server checks when storage is disabled.
  }
}

export function watchSessionChanges(invalidate) {
  const channel = openChannel();
  if (channel) channel.onmessage = invalidate;
  const onStorage = event => {
    if (event.key === channelName && event.newValue) invalidate();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    channel?.close();
    window.removeEventListener('storage', onStorage);
  };
}

// A login on the admin port changes the cookie without sending a same-origin event.
export function watchActiveSession(invalidate, refresh) {
  let blurred = false;
  let suspended = false;
  const active = () => !blurred && !suspended && document.visibilityState !== 'hidden' && document.hasFocus();
  const update = () => {
    invalidate();
    if (active()) refresh();
  };
  const blur = () => {
    blurred = true;
    invalidate();
  };
  const focus = () => {
    blurred = false;
    update();
  };
  const hide = () => {
    suspended = true;
    invalidate();
  };
  const show = event => {
    if (!event.persisted) return;
    suspended = false;
    update();
  };
  const stop = watchSessionChanges(update);
  window.addEventListener('blur', blur);
  window.addEventListener('focus', focus);
  window.addEventListener('pagehide', hide);
  window.addEventListener('pageshow', show);
  document.addEventListener('visibilitychange', update);
  if (active()) refresh(true);
  return () => {
    stop();
    window.removeEventListener('blur', blur);
    window.removeEventListener('focus', focus);
    window.removeEventListener('pagehide', hide);
    window.removeEventListener('pageshow', show);
    document.removeEventListener('visibilitychange', update);
  };
}
