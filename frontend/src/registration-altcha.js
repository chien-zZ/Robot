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

export function mountRegistrationAltcha(host, { onChange } = {}) {
  ensureRegistrationAltcha();
  let payload = '';
  const widget = document.createElement('altcha-widget');
  widget.id = 'auth-altcha';
  widget.className = 'auth-altcha';
  widget.setAttribute('challenge', CHALLENGE_URL);
  widget.setAttribute('language', 'zh-cn');

  const clearWidget = () => {
    payload = '';
    if (typeof widget.reset === 'function') widget.reset();
  };

  widget.addEventListener('verified', event => {
    lastChallengeError = '';
    payload = typeof event?.detail?.payload === 'string' ? event.detail.payload : '';
    onChange?.({ state: 'verified', payload, error: '' });
  });
  widget.addEventListener('statechange', event => {
    const state = event?.detail?.state;
    if (state === 'verified') return;
    payload = '';
    if (state === 'error') {
      queueMicrotask(() => {
        const error = lastChallengeError || '人机验证失败，请点击重试';
        lastChallengeError = '';
        clearWidget();
        onChange?.({ state: 'error', payload: '', error });
      });
      return;
    }
    onChange?.({ state, payload: '', error: '' });
  });
  widget.addEventListener('expired', () => {
    clearWidget();
    onChange?.({ state: 'expired', payload: '', error: '人机验证已过期，请重新验证' });
  });

  host.replaceChildren(widget);
  return {
    widget,
    getPayload: () => payload,
    reset: clearWidget,
    focus() {
      const target = widget.querySelector('input[type="checkbox"], button, [tabindex]') ?? widget;
      target.focus?.();
    },
  };
}
