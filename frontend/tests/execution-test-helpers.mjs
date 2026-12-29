import { JSDOM } from 'jsdom';

export function setupView(t) {
  const dom = new JSDOM('<div id="view"></div>', { url: 'http://localhost' });
  const originalFetch = globalThis.fetch;
  globalThis.document = dom.window.document;
  globalThis.location = dom.window.location;
  t.after(() => {
    globalThis.fetch = originalFetch;
    dom.window.close();
    delete globalThis.document;
    delete globalThis.location;
  });
  return {
    view: document.querySelector('#view'),
    fresh: () => true,
    fail() {},
  };
}

export const json = (value, status = 200) => new Response(JSON.stringify(value), { status });

export const tick = () => new Promise(resolve => setTimeout(resolve, 0));

export function makeAttempt(overrides = {}) {
  return {
    attempt: 1,
    stage: 'generation',
    status: 'received',
    candidateId: 'cand-1',
    protocol: 'chat',
    purpose: 'answer',
    http: 200,
    requestedEffort: 'none',
    sentEffort: 'none',
    reportedEffort: null,
    reasoningStatus: 'unconfirmed',
    usageConflict: false,
    ms: null,
    firstOutputMs: null,
    costUsd: null,
    estimatedCostCny: null,
    input_tokens: null,
    output_tokens: null,
    total_tokens: null,
    cache_hit_tokens: null,
    cache_miss_tokens: null,
    cache_write_tokens: null,
    reasoning_tokens: null,
    ...overrides,
  };
}
