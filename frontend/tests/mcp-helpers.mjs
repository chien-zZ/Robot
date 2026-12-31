import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';

const adminBundle = buildSync({
  entryPoints: [fileURLToPath(new URL('../src/app.js', import.meta.url))],
  bundle: true, format: 'esm', write: false,
}).outputFiles[0].text;
const adminHtml = readFileSync(new URL('../index.html', import.meta.url), 'utf8');

export const DEFAULTS = {
  connectMs: 10000, executionMs: 30000, callsPerTurn: null, consecutiveFailures: null, resultBytes: 32768,
  dailyLimit: null, monthlyLimit: null, healthIntervalSeconds: null, healthDailyLimit: 24,
};

export const OAUTH_HOUR_OPTIONS = [24, 72, 168, 336, 720].map(hours => ({
  hours,
  label: `${hours} 小时（${hours / 24} 天）`,
}));

export const DEFAULT_OAUTH_HOURS = 720;

export const LIMIT_BOUNDS = {
  connectMs: [100, 30000],
  executionMs: [100, 120000],
  resultBytes: [1024, 32768],
  callsPerTurn: [1, 48],
  consecutiveFailures: [1, 12],
  dailyLimit: [1, 2147483647],
  monthlyLimit: [1, 2147483647],
  healthIntervalSeconds: [900, 604800],
  healthDailyLimit: [1, 96],
};

export const GLOBAL_AGENT_POLICY = {
  toolBatches: 8,
  toolDispatches: 20,
  toolDispatchesPerTool: 10,
  consecutiveFailures: 3,
  invalidArgumentsPerTool: 2,
  generationRequests: 10,
  timeoutMs: 150000,
  reuseReads: true,
  finalizeWithEvidence: true,
};

export const json = (value, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { 'Content-Type': 'application/json' },
});

export const tick = (ms = 25) => new Promise(resolve => setTimeout(resolve, ms));

export function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

export function stubDialogs(document) {
  for (const dialog of document.querySelectorAll('dialog')) {
    if (dialog.showModal) continue;
    dialog.showModal = () => dialog.setAttribute('open', '');
    dialog.close = () => {
      if (!dialog.hasAttribute('open')) return;
      dialog.removeAttribute('open');
      dialog.dispatchEvent(new document.defaultView.Event('close'));
    };
  }
}

export function mountAdmin(t, { url = 'http://127.0.0.1:8080/admin#mcp', fetchImpl }) {
  const dom = new JSDOM(adminHtml, { url, runScripts: 'outside-only' });
  const { window } = dom;
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  window.fetch = fetchImpl;
  window.__echoNavigate = () => {};
  window.eval('"use strict";\n' + adminBundle);
  t.after(() => dom.window.close());
  return { window, document: window.document };
}

export function makeServer(overrides = {}) {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    revision: 1,
    name: 'Weather',
    responsibility: '',
    responsibilityStale: false,
    notes: '公开天气文档',
    endpoint: 'https://weather.chukai.io/mcp',
    enabled: true,
    auth: { mode: 'none', name: null, configured: false },
    oauth: null,
    oauthHours: DEFAULT_OAUTH_HOURS,
    queryParams: {},
    extraHeaders: {},
    limits: { ...DEFAULTS, healthIntervalSeconds: 3600, healthDailyLimit: 24 },
    discoveredAt: '2026-12-17T10:00:00Z',
    health: { status: 'ok', checkedAt: '2026-12-17T10:05:00Z', nextCheckAt: '2026-12-17T11:05:00Z', cooldownUntil: null },
    ...overrides,
  };
}

export const fp = hex => hex.repeat(64).slice(0, 64);

export function makeTools() {
  return [
    {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      name: 'geocode_location',
      state: 'approved',
      modelName: 'mcp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      description: '地理编码 <img src=x onerror=alert(1)>',
      schema: { type: 'object', properties: { name: { type: 'string' } }, additionalProperties: false },
      selectable: true,
      fingerprint: fp('a'),
      readOnly: 'declared',
      readOnlyAttested: false,
    },
    {
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      name: 'get_weather_forecast',
      state: 'off',
      modelName: 'mcp_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      description: '天气预报',
      schema: { type: 'object', properties: { latitude: { type: 'number' } }, additionalProperties: false },
      selectable: true,
      fingerprint: fp('b'),
      readOnly: 'attestation_required',
      readOnlyAttested: false,
    },
    {
      id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      name: 'mutate_weather',
      state: 'off',
      modelName: 'mcp_cccccccccccccccccccccccccccccccc',
      description: '写入接口',
      schema: { type: 'object', properties: {}, additionalProperties: false },
      selectable: false,
      fingerprint: fp('c'),
      readOnly: 'blocked',
      readOnlyAttested: false,
    },
  ];
}
