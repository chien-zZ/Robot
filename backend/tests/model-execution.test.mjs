import assert from 'node:assert/strict';
import test from 'node:test';
import { ConsoleStore } from '../console-store.mjs';
import { attachUpstreamStream } from '../model-adapter.mjs';
import { modelExecution } from '../model-execution.mjs';
import { normalizePool } from '../model-pool.mjs';
import { reasoningWire } from '../model-reasoning.mjs';
import { responder } from '../reply.mjs';
import { executionMetadata, traceExecution } from '../trace-execution.mjs';
import { publicProgress, trackWebProgress } from '../web-progress.mjs';
import { externalDisplayHint, localDisplayHint } from '../web-progress-display.mjs';
import { estimateFlashCny } from '../deepseek-pricing.mjs';

test('effort defaults and wire mappings follow the dispatched protocol and official provider', () => {
  const base = 'https://model.invalid/v1';
  const legacy = normalizePool({ base, model: 'test' })[0];
  assert.equal(legacy.reasoningEffort, 'none');
  assert.deepEqual(reasoningWire(legacy, '/chat/completions').fields, { reasoning_effort: 'none' });
  assert.deepEqual(reasoningWire({ base, reasoningEffort: 'provider_default' }, '/responses').fields, {});
  assert.deepEqual(reasoningWire({ base, reasoningEffort: 'medium' }, '/responses').fields, { reasoning: { effort: 'medium' } });
  const official = { base: 'https://api.deepseek.com/v1', reasoningEffort: 'xhigh' };
  assert.deepEqual(reasoningWire(official, '/chat/completions').fields, { thinking: { type: 'enabled' }, reasoning_effort: 'high' });
  assert.deepEqual(reasoningWire(official, '/responses').fields, { reasoning: { effort: 'high' } });
  assert.deepEqual(reasoningWire({ ...official, reasoningEffort: 'none' }, '/chat/completions').fields, { thinking: { type: 'disabled' } });
});

test('test connection measures one candidate and reports ignored or rejected settings', async t => {
  const requests = [];
  let reject = false;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    requests.push(JSON.parse(options.body));
    if (reject) return Response.json({ error: { param: 'reasoning.effort', message: 'private provider text' } }, { status: 400 });
    return Response.json({ status: 'completed', reasoning: { effort: 'high' }, usage: { input_tokens: 4, output_tokens: 2 },
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'OK' }] }] });
  });
  const db = { query: async () => ({ rows: [{ revision: 4, settings: {} }] }) };
  const store = new ConsoleStore(db, Buffer.alloc(32));
  const candidate = { id: 'probe', protocol: 'responses', base: 'https://probe.invalid/v1', model: 'test', reasoningEffort: 'low' };
  const probe = () => store.configure({ revision: 4, candidate }, false);
  const result = await probe();
  assert.equal(result.execution.reasoningStatus, 'mismatch');
  assert.equal(result.execution.reportedEffort, 'high');
  assert.equal(result.execution.firstOutputMs, null);
  assert.equal(result.execution.tokens.input_tokens, 4);
  assert.equal(result.warnings.length, 1);
  reject = true;
  await assert.rejects(probe(), error => error.status === 502 && error.details.execution.reasoningStatus === 'unsupported' &&
    !JSON.stringify(error.details).includes('private provider text'));
  assert.equal(requests.length, 2);
  assert.ok(requests.every(body => body.reasoning.effort === 'low'));
});

const sse = frames => new Response(frames.map(item => `data: ${typeof item === 'string' ? item : JSON.stringify(item)}\n\n`).join(''),
  { headers: { 'content-type': 'text/event-stream' } });

test('a Responses stream reporting none and zero tokens can contain empty reasoning placeholders', async () => {
  const metric = modelExecution({ requested: 'none', sent: 'none' }, 'https://gateway.invalid');
  const placeholder = { type: 'reasoning', summary: [{ type: 'summary_text', text: ' ' }], content: [], encrypted_content: 'opaque' };
  const usage = { output_tokens: 3, output_tokens_details: { reasoning_tokens: 0 } };
  const stream = attachUpstreamStream(sse([
    { type: 'response.output_item.added', output_index: 0, item: placeholder },
    { type: 'response.completed', response: { status: 'completed', reasoning: { effort: 'none' }, usage, output: [placeholder] } },
  ]), '/responses', {}, { observe: metric.observe, noteThought: metric.noteThought });
  await stream.json();
  assert.equal(metric.snapshot().reasoningStatus, 'confirmed');
  assert.equal(metric.snapshot().tokens.reasoning_tokens, 0);
});

test('explicit thinking and actual inline thought contradict none without exposing thought text', async () => {
  for (const data of [
    { thinking: { type: 'enabled' } },
    { choices: [{ message: { content: '<think>private thought</think>safe' } }] },
    { output: [{ type: 'reasoning', summary: [{ type: 'summary_text', text: 'private thought' }] }] },
  ]) {
    const metric = modelExecution({ requested: 'provider_default', sent: null }, 'https://gateway.invalid');
    metric.observe({ reasoning_effort: 'none', ...data });
    assert.equal(metric.snapshot().reasoningStatus, 'mismatch');
  }
  for (const [thought, expected] of [['private thought', 'mismatch'], [' \n ', 'confirmed']]) {
    const metric = modelExecution({ requested: 'none', sent: 'none' }, 'https://gateway.invalid');
    const delta = [];
    const stream = attachUpstreamStream(sse([
      ...['<thi', 'nk>', thought, '</thi', 'nk>', 'safe'].map(content => ({ choices: [{ delta: { content } }] })),
      { choices: [{ delta: {}, finish_reason: 'stop' }], reasoning_effort: 'none' },
      '[DONE]',
    ]), '/chat/completions', { delta: chunk => delta.push(chunk) }, { observe: metric.observe, noteThought: metric.noteThought });
    assert.equal((await stream.json()).choices[0].message.content, 'safe');
    assert.equal(delta.join(''), 'safe');
    assert.equal(metric.snapshot().reasoningStatus, expected);
    assert.doesNotMatch(JSON.stringify(metric.snapshot()), /private thought/u);
  }
});

test('Chat streaming measures a call delta, preserves continuation, and does not double count usage', async () => {
  const usage = { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14, cost_usd: 0.002,
    prompt_tokens_details: { cached_tokens: 6 }, completion_tokens_details: { reasoning_tokens: 2 } };
  const metric = modelExecution({ requested: 'high', sent: 'high' }, 'https://api.deepseek.com');
  const stream = attachUpstreamStream(sse([
    { choices: [{ delta: { reasoning_content: 'private chain' } }] },
    { choices: [{ delta: { tool_calls: [{ id: 'call', function: { name: 'calculate', arguments: '{}' } }] } }] },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    { choices: [], usage, reasoning_effort: 'high' },
    { choices: [], usage },
    '[DONE]',
  ]), '/chat/completions', {}, { firstOutput: metric.firstOutput, observe: metric.observe, keepReasoning: true });
  assert.equal((await stream.json()).choices[0].message.reasoning_content, 'private chain');
  const view = metric.snapshot();
  assert.ok(view.firstOutputMs >= 0);
  assert.equal(view.reasoningStatus, 'confirmed');
  assert.deepEqual(view.tokens, { input_tokens: 10, output_tokens: 4, total_tokens: 14,
    cache_hit_tokens: 6, cache_miss_tokens: 4, reasoning_tokens: 2 });
  assert.equal(view.costUsd, 0.002);
});

test('Responses retains confirmed effort and measured output through a partial failure', async () => {
  const metric = modelExecution({ requested: 'low', sent: 'low' }, 'https://gateway.invalid');
  const options = { firstOutput: metric.firstOutput, observe: metric.observe };
  const stream = attachUpstreamStream(sse([
    { type: 'response.output_item.added', output_index: 0, item: { type: 'message', phase: 'final_answer' } },
    { type: 'response.output_text.delta', output_index: 0, delta: 'partial' },
    { type: 'response.incomplete', response: { status: 'incomplete', reasoning: { effort: 'low' }, usage: { output_tokens: 3 } } },
  ]), '/responses', { delta() {} }, options);
  await assert.rejects(stream.json(), /未完成/u);
  const partial = metric.snapshot();
  assert.ok(partial.firstOutputMs >= 0);
  assert.equal(partial.tokens.output_tokens, 3);
  assert.equal(partial.reasoningStatus, 'confirmed');
  assert.equal(partial.costUsd, null);
});

test('one live search step represents a provider call through its completed Responses envelope', async t => {
  const call = { type: 'web_search_call', id: 'hidden-search', status: 'completed', action: {
    sources: [{ type: 'url', url: 'https://public.invalid/fact' }],
  } };
  const message = { type: 'message', content: [{ type: 'output_text', text: '查到了。' }] };
  t.mock.method(globalThis, 'fetch', async () => sse([
    { type: 'response.output_item.added', output_index: 0, item: { ...call, status: 'in_progress' } },
    { type: 'response.web_search_call.searching', output_index: 0, item_id: call.id },
    { type: 'response.web_search_call.completed', output_index: 0, item_id: call.id },
    { type: 'response.completed', response: { status: 'completed', output: [call, message] } },
  ]));
  const candidate = { base: 'https://search.invalid', model: 'test', protocol: 'responses', webSearch: true };
  const frames = [];
  const progress = trackWebProgress(1, async () => true, update => frames.push(update));
  const run = responder({ reply: { mode: 'model' } }, { pool: [candidate] });
  assert.match(await run('请联网查询', [], undefined, { webSearch: true, turn: { progress } }), /查到了/u);
  const searches = frames.filter(({ step }) => step.kind === 'search');
  assert.deepEqual(searches.map(({ step }) => [step.id, step.status]), [['1.2', 'running'], ['1.2', 'completed']]);
  assert.ok(searches.every(({ step }) => step.displayHint === 'web_search' && step.displayLabel === '搜索网页'));
  assert.doesNotMatch(JSON.stringify(frames), /hidden-search|public\.invalid/u);
});

test('failed native search buffers later drafts and preserves independent tool answers without links', async t => {
  const search = { type: 'web_search_call', id: 'search', status: 'failed' };
  const calculate = { type: 'function_call', call_id: 'math', name: 'calculate', arguments: '{"expression":"6*7"}' };
  const candidate = { base: 'https://search.invalid', model: 'test', protocol: 'responses', webSearch: true };
  const run = responder({ reply: { mode: 'model' } }, { pool: [candidate] });
  let searchOnly = false, unrelatedDraft = false;
  t.mock.method(globalThis, 'fetch', async (_, { body }) => {
    const feedback = JSON.parse(body).input.find(item => item.type === 'function_call_output');
    const finish = (...output) => ({ type: 'response.completed', response: { status: 'completed', output } });
    if (!feedback && !searchOnly) return sse([{ type: 'response.output_item.done', output_index: 0, item: search }, finish(search, calculate)]);
    const text = feedback && !unrelatedDraft ? '计算结果是 42。天气暂时无法核实。' : '天气晴朗。';
    const message = { type: 'message', content: [{ type: 'output_text', text }] };
    return sse([
      ...(searchOnly ? [{ type: 'response.output_item.done', output_index: 1, item: search }] : []),
      { type: 'response.output_item.added', output_index: 0, item: message },
      { type: 'response.output_text.delta', output_index: 0, delta: text },
      searchOnly ? finish(message, search) : finish(message),
    ]);
  });
  const deltas = [];
  const ask = onSearch => run('计算 6*7 并查询天气。', [], undefined,
    { webSearch: true, turn: { delta: text => deltas.push(text) }, onSearch });
  assert.equal(await ask(items => assert.deepEqual(items, [])), '计算结果是 42。天气暂时无法核实。');
  assert.equal(await ask(), '计算结果是 42。天气暂时无法核实。');
  unrelatedDraft = true;
  assert.equal(await ask(), '本次搜索未返回可核对的来源链接，暂时无法核实答案。');
  searchOnly = true;
  assert.equal(await ask(), '本次搜索未返回可核对的来源链接，暂时无法核实答案。');
  assert.deepEqual(deltas, []);
});

test('supplemental search progress requires evidence that a provider search actually completed', async t => {
  const candidate = { base: 'https://supplement.invalid', model: 'test', protocol: 'responses', webSearch: true };
  const run = responder({ reply: { mode: 'model' } }, { pool: [candidate] });
  let output;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ status: 'completed', output }));
  const search = { type: 'web_search_call', results: [{ url: 'https://public.invalid/fact', snippet: 'fact' }] };
  for (const [body, expected] of [[[], 'failed'], [[{ ...search, status: 'failed' }], 'failed'], [[search], 'completed']]) {
    output = body;
    const frames = [];
    const progress = trackWebProgress(1, async () => true, update => frames.push(update));
    await run('查证', [], undefined, { supplement: true, turn: { progress } });
    assert.deepEqual(frames.map(({ step }) => [step.kind, step.status]), [['search', 'running'], ['search', expected]]);
  }
});

test('derived cache misses stay unknown after either operand conflicts', () => {
  for (const changed of [{ input_tokens: 9 }, { prompt_cache_hit_tokens: 3 }]) {
    const metric = modelExecution({ requested: 'none', sent: 'none' }, 'https://gateway.invalid');
    metric.observe({ usage: { input_tokens: 10, prompt_cache_hit_tokens: 4 } });
    assert.equal(metric.snapshot().tokens.cache_miss_tokens, 6);
    metric.observe({ usage: changed });
    assert.equal(metric.snapshot().usageConflict, true);
    assert.equal(metric.snapshot().tokens.cache_miss_tokens, undefined);
  }
});

test('trace summarizes one result per attempt with explicit gaps and conflicts', () => {
  const metric = modelExecution({ requested: 'none', sent: 'none' }, 'https://gateway.invalid');
  metric.observe({ usage: { input_tokens: 6, prompt_tokens: 4, completion_tokens: 2, completion_tokens_details: { reasoning_tokens: 1 } } });
  const view = metric.snapshot();
  const event = (stage, status, detail) => ({ stage, status, detail: { purpose: 'answer', ...detail } });
  const { attempts, stages } = traceExecution([
    event('model.request', 'submitted', { attempt: 1 }),
    event('model.http', 'http_error', { attempt: 1, ms: 2 }),
    event('model.response', 'http_error', { attempt: 1, ms: 2 }),
    event('model.response', 'partial', { ...view, ...view.tokens, attempt: 2, ms: 8 }),
    event('model.request', 'submitted', { attempt: 3 }),
  ], 5);
  assert.equal(attempts[1].reasoningStatus, 'mismatch');
  assert.equal(attempts[1].usageConflict, true);
  assert.equal(attempts[1].input_tokens, null);
  assert.equal(attempts[2].status, 'interrupted');
  assert.deepEqual(stages.generation.ms, { total: 10, measured: 2 });
  assert.deepEqual(stages.generation.output_tokens, { total: 2, measured: 1 });
  assert.deepEqual(stages.generation.costUsd, { total: null, measured: 0 });
});

test('trace accounting distinguishes known zeroes from unmeasured attempts and rejects unknown labels', () => {
  const event = (stage, status, data) => ({ stage, status, detail: { ...executionMetadata(data, stage), attempt: data.attempt, ms: data.ms } });
  const execution = traceExecution([
    event('model.request', 'submitted', { attempt: 1, purpose: 'tool_summary', protocolFallback: true, requestAttempt: 2 }),
    event('model.http', 'http_error', { attempt: 1 }),
    event('model.response', 'cancelled', { attempt: 1 }),
    event('model.response', 'received', { attempt: 2, purpose: 'audit' }),
    event('audit', 'NEEDS_KNOWLEDGE', { purpose: 'audit' }),
    event('tool.result', 'ok', { admission: 'reused', ms: 99 }),
    event('tool.result', 'ok', { admission: 'private-local-label' }),
    event('mcp.attempt', 'quota', { attempt: 1, mcp: { businessRequests: 0, handshakeRequests: 0, charged: 0, settlement: 'not_reserved' } }),
    event('mcp.attempt', 'timeout', { attempt: 2, mcp: { charged: 1, settlement: 'unknown', queueStatus: 'timeout' } }),
    event('mcp.attempt', 'private-remote-error', { mcp: { queueStatus: 'private-queue-label' } }),
    event('knowledge.retrieval.timing', 'failed', { ms: 3 }),
    event('knowledge.retrieval', 'failed', {}),
    event('knowledge.retrieval', 'matched', { route: 'audit_recovery', source: 'supplemental' }),
    event('knowledge.validation', 'source_changed', { route: 'audit_recovery', phase: 'dispatch' }),
  ], 10);
  assert.equal(execution.requestAttempt, 2);
  assert.deepEqual(execution.purposes.tool_summary, { stage: 'generation', attempts: 1, statuses: { cancelled: 1 },
    protocolFallbacks: { total: 1, measured: 1 } });
  assert.deepEqual(execution.purposes.audit.protocolFallbacks, { total: null, measured: 0 });
  assert.deepEqual(execution.review, { audit: { NEEDS_KNOWLEDGE: 1 } });
  assert.deepEqual(execution.local.admissions, { reused: 1, unknown: 1 });
  assert.equal(execution.timing['tool.result'], undefined);
  assert.deepEqual(execution.mcp.totals.charged, { total: 0, measured: 1 });
  assert.deepEqual(execution.mcp.totals.retries, { total: 1, measured: 2 });
  assert.equal(execution.mcp.unknownCharges, 2);
  assert.deepEqual(execution.mcp.queueStatuses, { unknown: 2, timeout: 1 });
  assert.deepEqual(execution.knowledge, { retrieval: { unknown: { unknown: { failed: 1 } }, audit_recovery: { supplemental: { matched: 1 } } },
    validation: { audit_recovery: { dispatch: { source_changed: 1 } } } });
  assert.doesNotMatch(JSON.stringify(execution), /private-/u);
});

test('progress emits only persisted, allowlisted current-attempt snapshots', async () => {
  const saves = [], emitted = [];
  const progress = trackWebProgress(2, async steps => (saves.push(steps), true), update => emitted.push(update));
  const review = progress.begin('review');
  await review.ready;
  await review.finish('revoked');
  assert.deepEqual(emitted.map(({ step }) => [step.id, step.status]), [['2.1', 'running'], ['2.1', 'revoked']]);
  const old = [...saves[0], { ...saves[0][0], id: '1.1' }, { ...saves[0][0], id: '2.2', kind: 'private-provider-name' }];
  old[0] = { ...old[0], text: 'raw reasoning', args: 'tool arguments' };
  assert.deepEqual(publicProgress(2, old, 'interrupted'), {
    attempt: 2, steps: [{ id: '2.1', kind: 'review', status: 'interrupted', durationMs: null }],
  });
  assert.deepEqual(publicProgress(2, undefined, 'running').steps, []);
});

test('a later successful progress write also publishes a previously missed terminal transition', async () => {
  const statuses = [];
  const progress = trackWebProgress(1, async steps => steps.length > 1 || steps[0].status === 'running',
    ({ step }) => statuses.push([step.id, step.status]));
  const first = progress.begin('generation');
  await first.finish('completed');
  await progress.begin('review').ready;
  assert.deepEqual(statuses, [['1.1', 'running'], ['1.1', 'completed'], ['1.2', 'running']]);
});

test('tool display hints use exact allowlisted operations and restore safe localized labels', async () => {
  const cases = [
    ['local_tool', 'get_current_time', 'clock', '查询当前时间'],
    ['local_tool', 'calculate', 'math', '计算数值'],
    ['local_tool', 'days_between', 'date', '计算日期'],
    ['local_tool', 'cancel_reminder', 'reminder', '处理提醒'],
    ['local_tool', 'read_url', 'page', '读取网页'],
    ['external_tool', 'geocode_location', 'location', '查询地点'],
    ['external_tool', 'get_weather_forecast', 'weather', '查询天气'],
    ['external_tool', 'get_air_quality', 'air_quality', '查询空气质量'],
    ['external_tool', 'get_weather_forecast_private', 'generic', '查询外部工具'],
  ];
  let stored;
  const frames = [];
  const progress = trackWebProgress(1, async steps => { stored = steps; return true; }, frame => frames.push(frame.step));
  for (const [kind, name, hint, label] of cases) {
    const select = kind === 'local_tool' ? localDisplayHint : externalDisplayHint;
    const step = progress.begin(kind, select(name));
    await step.finish('completed');
    assert.deepEqual(frames.slice(-2).map(item => [item.displayHint, item.displayLabel]), [[hint, label], [hint, label]]);
  }
  assert.deepEqual(publicProgress(1, stored, 'completed').steps, progress.current);
  const old = [{ id: '1.1', kind: 'local_tool', status: 'completed', displayHint: 'secret', displayLabel: 'forged' }];
  const [legacy] = publicProgress(1, old, 'completed').steps;
  assert.equal(legacy.displayHint, 'generic');
  assert.equal(legacy.displayLabel, '使用本地工具');
  const [safe, ignored] = publicProgress(1, [
    { ...old[0], status: 'failed', failureReason: 'timeout', failureLabel: 'untrusted URL and credentials' },
    { ...old[0], id: '1.2', status: 'failed', failureReason: 'raw provider error' },
  ], 'completed').steps;
  assert.deepEqual([safe.failureReason, safe.failureLabel], ['timeout', '查询超时']);
  assert.equal(ignored.failureReason, undefined);
  assert.equal(ignored.failureLabel, undefined);
  assert.doesNotMatch(JSON.stringify(frames), /get_current_time|days_between|get_weather_forecast_private/u);
});

const flashUsage = { input_tokens: 1000000, output_tokens: 1000000, cache_hit_tokens: 1000000, cache_miss_tokens: 0 };
test('Flash estimates use Beijing windows, published holidays, and ranges for unknown holidays', () => {
  const value = (timestamp, duration = 0) => estimateFlashCny(flashUsage, Date.parse(timestamp + '+08:00'), duration);
  for (const [timestamp, tier, min, max, duration] of [
    ['2026-12-18T09:00:00', 'peak', 8.04, 8.04, 0],
    ['2026-12-18T12:00:00', 'off_peak', 4.02, 4.02, 0],
    ['2026-12-18T14:00:00', 'peak', 8.04, 8.04, 0],
    ['2026-12-18T18:00:00', 'off_peak', 4.02, 4.02, 0],
    ['2026-12-18T11:59:59', 'range', 4.02, 8.04, 2000],
    ['2027-01-01T10:00:00', 'off_peak', 4.02, 4.02, 0],
    ['2027-02-14T10:00:00', 'off_peak', 4.02, 4.02, 0],
    ['2028-01-03T10:00:00', 'range', 4.02, 8.04, 0],
    ['2028-01-03T13:00:00', 'off_peak', 4.02, 4.02, 0],
  ]) {
    const estimate = value(timestamp, duration);
    assert.deepEqual([estimate.tier, estimate.min, estimate.max], [tier, min, max], timestamp);
  }
  assert.equal(value('2026-12-17T10:00:00'), null);
});

test('Flash CNY needs final cache usage and preserves historical rates apart from actual USD', async () => {
  const make = (base = 'https://api.deepseek.com/v1', model = 'deepseek-flash') =>
    modelExecution({ requested: 'low', sent: 'low' }, base, { model, now: () => Date.parse('2027-01-04T10:00:00+08:00') });
  const packet = { model: 'DeepSeek-V4.1-Flash-1214', usage: { prompt_tokens: 1000000, completion_tokens: 1000000,
    prompt_cache_hit_tokens: 250000, cost_usd: 1.75 } };
  const metric = make();
  const stream = attachUpstreamStream(sse([
    { choices: [{ delta: { content: '测试正文' }, finish_reason: 'stop' }] },
    { choices: [], ...packet },
    '[DONE]',
  ]), '/chat/completions', {}, { observe: metric.observe });
  await stream.json();
  assert.equal(metric.snapshot().estimatedCostCny, null);
  const view = metric.snapshot(false, true);
  assert.equal(view.estimatedCostCny.min, 9.51);
  assert.equal(view.costUsd, 1.75);
  assert.equal(view.estimatedCostCny.provenance.quotedOn, '2026-12-18');
  const saved = JSON.parse(JSON.stringify(view));
  saved.estimatedCostCny.provenance.rates.peak.output = 7;
  const detail = { attempt: 1, purpose: 'answer', ...executionMetadata(saved, 'model.response') };
  assert.equal(detail.estimatedCostCny.provenance.rates.peak.output, 7);
  const { stages } = traceExecution([{ stage: 'model.response', status: 'received', detail }], 1);
  assert.deepEqual(stages.generation.estimatedCostCny, { min: 9.51, max: 9.51, measured: 1 });
  assert.deepEqual(stages.generation.costUsd, { total: 1.75, measured: 1 });

  for (const [excluded, data, final] of [
    [make('https://gateway.invalid/v1'), packet, true],
    [make('https://api.deepseek.com/v1', 'deepseek-v4-pro'), packet, true],
    [make(), { ...packet, model: 'deepseek-v4-pro' }, true],
    [make(), { usage: { input_tokens: 30, output_tokens: 10 } }, true],
    [make(), { ...packet, usage: { ...packet.usage, prompt_cache_miss_tokens: 1 } }, true],
    [make(), packet, false],
  ]) {
    excluded.observe(data, final);
    assert.equal(excluded.snapshot(false, true).estimatedCostCny, null);
  }
});

test('a completed official Responses dispatch exposes its CNY estimate and no billed USD', async t => {
  t.mock.method(Date, 'now', () => Date.parse('2027-01-01T10:00:00+08:00'));
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, 'https://api.deepseek.com/v1/responses');
    return Response.json({ status: 'completed', model: 'deepseek-flash',
      usage: { input_tokens: 1000000, input_tokens_details: { cached_tokens: 1000000 }, output_tokens: 1000000 },
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'OK' }] }] });
  });
  const pool = [{ model: 'deepseek-flash', base: 'https://api.deepseek.com/v1', protocol: 'responses' }];
  const receive = t.mock.fn();
  assert.equal(await responder({ reply: { mode: 'model' } }, { pool })('test', [], undefined,
    { purpose: 'connection_test', onModelExecution: receive }), 'OK');
  const [{ arguments: [view] }] = receive.mock.calls;
  assert.equal(view.estimatedCostCny.min, 4.02);
  assert.equal(view.estimatedCostCny.tier, 'off_peak');
  assert.equal(view.costUsd, null);
});
