import 'altcha/external';
import 'altcha/i18n/zh-cn';

const ALGORITHM = 'PBKDF2/SHA-256';
export const CHALLENGE_URL = '/api/register/challenge';
export const WORKER_URL = '/altcha-worker.js';
let lastChallengeError = '';

function formatAltchaError(err) {
  const message = typeof err?.message === 'string' ? err.message.trim() : '';
  const text = /[\u4e00-\u9fff]/u.test(message)
    ? message
    : (err?.name === 'RequestError' ? '无法加载人机验证，请检查网络后重试' : '人机验证失败，请点击重试');
  lastChallengeError = text;
  return text;
}

async function fetchChallenge(input, init) {
  lastChallengeError = '';
  const res = await globalThis.fetch(input, init);
  if (res.ok) return res;
  let message = '';
  try {
    const data = await res.clone().json();
    if (typeof data?.message === 'string' && data.message.trim()) message = data.message.trim();
  } catch {
    // Ignore non-JSON error bodies and fall back to status-based Chinese copy.
  }
  if (message) throw Error(message);
  if (res.status === 429) throw Error('人机验证请求过多，请稍后重试');
  if (res.status >= 500) throw Error('人机验证服务暂不可用，请稍后重试');
  throw Error(`人机验证加载失败（HTTP ${res.status}）`);
}

export function ensureRegistrationAltcha() {
  const runtime = globalThis.$altcha;
  if (!runtime) return;
  if (!runtime.algorithms.has(ALGORITHM)) {
    runtime.algorithms.set(ALGORITHM, () => new Worker(WORKER_URL));
  }
  runtime.defaults.set({
    language: 'zh-cn',
    hideFooter: true,
    hideLogo: true,
    fetch: fetchChallenge,
    formatError: formatAltchaError,
  });
}

function bindAltchaEvents(widget, state, clearWidget, onChange) {
  const blockLocked = event => {
    if (!state.codeSent && !state.sending) return;
    if (event.type === 'keydown' && event.key !== ' ' && event.key !== 'Enter') return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  for (const type of ['click', 'change', 'keydown']) {
    widget.addEventListener(type, blockLocked, true);
  }
  widget.addEventListener('verified', event => {
    if (state.codeSent || state.sending) return;
    lastChallengeError = '';
    state.payload = typeof event?.detail?.payload === 'string' ? event.detail.payload : '';
    onChange?.({ state: 'verified', payload: state.payload, error: '' });
  });
  widget.addEventListener('statechange', event => {
    const next = event?.detail?.state;
    if (next === 'verified' || state.codeSent || state.sending) return;
    state.payload = '';
    if (next === 'error') {
      queueMicrotask(() => {
        if (state.codeSent || state.sending) return;
        const error = lastChallengeError || '人机验证失败，请点击重试';
        lastChallengeError = '';
        clearWidget();
        onChange?.({ state: 'error', payload: '', error });
      });
      return;
    }
    onChange?.({ state: next, payload: '', error: '' });
  });
  widget.addEventListener('expired', () => {
    if (state.codeSent || state.sending) return;
    clearWidget();
    onChange?.({ state: 'expired', payload: '', error: '人机验证已过期，请重新验证' });
  });
}

export function mountRegistrationAltcha(host, { onChange } = {}) {
  ensureRegistrationAltcha();
  const state = { payload: '', codeSent: false, sending: false };
  const widget = document.createElement('altcha-widget');
  widget.id = 'auth-altcha';
  widget.className = 'auth-altcha';
  widget.setAttribute('challenge', CHALLENGE_URL);
  widget.setAttribute('language', 'zh-cn');

  const clearWidget = () => {
    state.payload = '';
    state.codeSent = false;
    state.sending = false;
    widget.removeAttribute('data-code-sent');
    if (typeof widget.reset === 'function') widget.reset();
  };

  const markCodeSent = () => {
    state.payload = '';
    state.sending = false;
    state.codeSent = true;
    widget.setAttribute('data-code-sent', 'true');
    if (typeof widget.reset === 'function') widget.reset('verified');
  };

  const consumePayload = () => {
    if (state.codeSent || state.sending || !state.payload) return '';
    const proof = state.payload;
    state.payload = '';
    state.sending = true;
    return proof;
  };

  bindAltchaEvents(widget, state, clearWidget, onChange);
  host.replaceChildren(widget);
  return {
    widget,
    getPayload: () => (state.codeSent || state.sending ? '' : state.payload),
    consumePayload,
    isCodeSent: () => state.codeSent,
    markCodeSent,
    reset: clearWidget,
    focus() {
      const target = widget.querySelector('input[type="checkbox"], button, [tabindex]') ?? widget;
      target.focus?.();
    },
  };
}
