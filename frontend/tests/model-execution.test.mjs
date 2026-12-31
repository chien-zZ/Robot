import test from 'node:test';
import assert from 'node:assert/strict';
import { model } from '../src/model.js';
import { json, setupView, tick } from './execution-test-helpers.mjs';

test('候选模型独立配置推理强度：旧池默认 none、支持换序保存、DeepSeek 映射提示与 422 定位', async t => {
  const ui = setupView(t);
  const savedBodies = [];
  const legacyPool = [
    {
      id: 'cand-a', label: '主用 Responses', base: 'https://api.openai.com/v1',
      model: 'gpt-5', protocol: 'responses', webSearch: true, enabled: true, hasKey: true,
    },
    {
      id: 'cand-b', label: 'DeepSeek 官方', base: 'https://api.deepseek.com/v1',
      model: 'deepseek-flash', protocol: 'chat', webSearch: false, enabled: true, hasKey: true,
      reasoningEffort: 'xhigh',
    },
  ];
  let fail422Once = true;
  globalThis.fetch = async (url, options) => {
    if (!options?.method) return json({ revision: 3, mode: 'model', text: '收到', systemPrompt: '', pool: legacyPool });
    if (url === '/api/model/save') {
      const body = JSON.parse(options.body);
      savedBodies.push(body);
      if (fail422Once) {
        fail422Once = false;
        return json({
          message: '请选择有效的推理强度', field: 'reasoningEffort', candidateIndex: 0, candidateId: 'cand-b',
        }, 422);
      }
      return json({
        revision: 4, mode: body.mode, text: body.text, systemPrompt: body.systemPrompt ?? '',
        pool: body.pool.map(item => ({ ...item, hasKey: true })),
      });
    }
    return json({ message: 'not found' }, 404);
  };
  await model(ui);

  const selectA = ui.view.querySelector('.pool-card[data-id="cand-a"] select[data-field="reasoningEffort"]');
  const selectB = ui.view.querySelector('.pool-card[data-id="cand-b"] select[data-field="reasoningEffort"]');
  assert.equal(selectA.value, 'none', 'missing reasoningEffort must normalize to none');
  assert.equal(selectB.value, 'xhigh');
  assert.match(ui.view.querySelector('.pool-card[data-id="cand-b"] .pool-reasoning-hint').textContent, /xhigh 映射为 high/);

  selectA.value = 'provider_default';
  selectA.onchange();
  assert.match(ui.view.querySelector('.pool-card[data-id="cand-a"] .pool-reasoning-hint').textContent, /省略推理强度字段/);
  [...ui.view.querySelectorAll('button')].find(btn => btn.textContent === '添加候选模型').click();
  const cards = ui.view.querySelectorAll('.pool-card');
  assert.equal(cards.length, 3);
  assert.equal(cards[2].querySelector('select[data-field="reasoningEffort"]').value, 'none');

  cards[2].querySelector('button[aria-label="删除候选 3"]').click();
  ui.view.querySelector('button[aria-label="上移候选 2"]').click();
  const reordered = ui.view.querySelectorAll('.pool-card');
  assert.equal(reordered[0].dataset.id, 'cand-b');
  assert.equal(reordered[0].querySelector('select[data-field="reasoningEffort"]').value, 'xhigh');
  assert.equal(reordered[1].dataset.id, 'cand-a');
  assert.equal(reordered[1].querySelector('select[data-field="reasoningEffort"]').value, 'provider_default');

  ui.view.querySelector('button[type=submit]').click();
  await tick();
  const triggerB = reordered[0].querySelector('select[data-field="reasoningEffort"]').parentElement.querySelector('.select-trigger');
  assert.equal(triggerB.getAttribute('aria-invalid'), 'true');
  assert.equal(reordered[0].querySelector('.pool-card-status').textContent, '请选择有效的推理强度');

  const selectBReordered = reordered[0].querySelector('select[data-field="reasoningEffort"]');
  selectBReordered.value = 'low';
  selectBReordered.onchange();
  assert.equal(triggerB.getAttribute('aria-invalid'), null);

  ui.view.querySelector('button[type=submit]').click();
  await tick();
  const lastSaved = savedBodies.at(-1);
  for (const item of lastSaved.pool) assert.equal(Object.hasOwn(item, 'webSearch'), false);
  assert.deepEqual(lastSaved.pool.map(item => [item.id, item.reasoningEffort]), [
    ['cand-b', 'low'],
    ['cand-a', 'provider_default'],
  ]);
  assert.equal(ui.view.querySelector('.model > [role=status]').dataset.tone, 'success');
});

test('单候选测试连接区分 confirmed、provider_default、unconfirmed、mismatch 与 502 unsupported 且不阻塞保存', async t => {
  const ui = setupView(t);
  const testRequests = [];
  const testResponses = [
    () => json({
      ok: true, candidateId: 'cand-1', latencyMs: 142,
      execution: {
        http: 200, requestedEffort: 'xhigh', sentEffort: 'high', reportedEffort: 'high',
        reasoningStatus: 'confirmed', ms: 140, firstOutputMs: null,
        tokens: { input_tokens: 18, output_tokens: 6, reasoning_tokens: 2, cache_hit_tokens: 12, cache_miss_tokens: 6 },
        costUsd: null,
        estimatedCostCny: { currency: 'CNY', min: 0.0012, max: 0.0012, tier: 'off_peak' },
      },
      warnings: [],
    }),
    () => json({
      ok: true, candidateId: 'cand-1', latencyMs: 95,
      execution: {
        http: 200, requestedEffort: 'provider_default', sentEffort: null, reportedEffort: null,
        reasoningStatus: 'provider_default', ms: 92, firstOutputMs: null, tokens: {},
      },
      warnings: [],
    }),
    () => json({
      ok: true, candidateId: 'cand-1', latencyMs: 110,
      execution: {
        http: 200, requestedEffort: 'low', sentEffort: 'low', reportedEffort: null,
        reasoningStatus: 'unconfirmed', ms: 108, tokens: { input_tokens: 5, output_tokens: 3 },
      },
      warnings: ['上游未确认推理强度。'],
    }),
    () => json({
      ok: true, candidateId: 'cand-1', latencyMs: 120,
      execution: {
        http: 200, requestedEffort: 'low', sentEffort: 'low', reportedEffort: 'high',
        reasoningStatus: 'mismatch', ms: 118, tokens: { input_tokens: 4, output_tokens: 2 },
      },
      warnings: ['上游报告的推理设置或用量与请求不一致。'],
    }),
    () => json({
      message: '模型拒绝了推理强度设置，请检查该候选支持的强度',
      execution: {
        http: 400, requestedEffort: 'max', sentEffort: 'max', reportedEffort: null,
        reasoningStatus: 'unsupported', ms: 55, tokens: {},
      },
      warnings: ['上游拒绝了推理设置。'],
    }, 502),
  ];

  globalThis.fetch = async (url, options) => {
    if (!options?.method) {
      return json({
        revision: 1, mode: 'model', text: '收到', systemPrompt: '',
        pool: [{
          id: 'cand-1', label: 'DeepSeek Flash', base: 'https://api.deepseek.com/v1',
          model: 'deepseek-flash', protocol: 'chat', reasoningEffort: 'xhigh',
          enabled: true, hasKey: true,
        }],
      });
    }
    if (url === '/api/model/test') {
      testRequests.push(JSON.parse(options.body));
      return testResponses.shift()();
    }
    const body = JSON.parse(options.body);
    return json({ ...body, revision: 2, pool: body.pool.map(item => ({ ...item, hasKey: true })) });
  };
  await model(ui);

  const card = ui.view.querySelector('.pool-card[data-id="cand-1"]');
  const testBtn = card.querySelector('button[data-action=test]');
  const status = card.querySelector('.pool-card-status');
  const report = card.querySelector('.pool-test-report');

  testBtn.click();
  await tick();
  assert.equal(testRequests[0].candidate.reasoningEffort, 'xhigh');
  assert.equal(status.dataset.tone, 'success');
  assert.equal(report.hidden, false);
  assert.equal(report.querySelector('.exec-badge').dataset.status, 'confirmed');
  assert.match(report.textContent, /已确认/);
  assert.match(report.textContent, /由 xhigh 映射/);
  assert.match(report.textContent, /预计费用（人民币）/);
  assert.match(report.textContent, /¥0\.0012/);

  const effortSelect = card.querySelector('select[data-field="reasoningEffort"]');
  effortSelect.value = 'provider_default';
  effortSelect.onchange();
  testBtn.click();
  await tick();
  assert.equal(testRequests[1].candidate.reasoningEffort, 'provider_default');
  assert.equal(report.querySelector('.exec-badge').dataset.status, 'provider_default');
  assert.match(report.textContent, /省略参数/);
  assert.match(report.textContent, /未回报/);

  effortSelect.value = 'low';
  effortSelect.onchange();
  testBtn.click();
  await tick();
  assert.equal(status.dataset.tone, 'warn');
  assert.equal(report.querySelector('.exec-badge').dataset.status, 'unconfirmed');
  assert.match(report.querySelector('.pool-test-warnings').textContent, /未确认推理强度/);

  testBtn.click();
  await tick();
  assert.equal(status.dataset.tone, 'warn');
  assert.equal(report.querySelector('.exec-badge').dataset.status, 'mismatch');
  assert.match(report.textContent, /与请求不一致/);
  assert.match(report.textContent, /高（high）/);

  effortSelect.value = 'max';
  effortSelect.onchange();
  testBtn.click();
  await tick();
  assert.equal(status.dataset.tone, 'error');
  assert.match(status.textContent, /模型拒绝了推理强度设置/);
  assert.equal(report.hidden, false);
  assert.equal(report.querySelector('.exec-badge').dataset.status, 'unsupported');
  assert.match(report.textContent, /HTTP 400/);
  assert.match(report.querySelector('.pool-test-warnings').textContent, /上游拒绝了推理设置/);

  ui.view.querySelector('button[type=submit]').click();
  await tick();
  assert.equal(ui.view.querySelector('.model > [role=status]').dataset.tone, 'success');
});

test('修改候选推理强度/地址/协议/模型/密钥/提示词立即失效旧测试结果，并忽略编辑与删后撤销前的迟到测试', async t => {
  const ui = setupView(t);
  const gates = [];
  const pool = [
    {
      id: 'cand-1', label: '主用', base: 'https://api.openai.com/v1',
      model: 'gpt-5', protocol: 'responses', reasoningEffort: 'low',
      enabled: true, hasKey: true,
    },
    {
      id: 'cand-2', label: '备选', base: 'https://api.deepseek.com/v1',
      model: 'deepseek-flash', protocol: 'chat', reasoningEffort: 'high',
      enabled: true, hasKey: true,
    },
  ];
  globalThis.fetch = async (_url, options) => {
    if (!options?.method) return json({ revision: 1, mode: 'model', text: '收到', systemPrompt: '原提示词', pool });
    const gate = Promise.withResolvers();
    gates.push(gate);
    return gate.promise;
  };
  await model(ui);

  const okProbe = (id = 'cand-1') => json({
    ok: true, candidateId: id, latencyMs: 88,
    execution: {
      http: 200, requestedEffort: 'low', sentEffort: 'low', reportedEffort: 'low',
      reasoningStatus: 'confirmed', ms: 85, tokens: { input_tokens: 5, output_tokens: 2 },
    },
    warnings: [],
  });
  const card1 = () => ui.view.querySelector('.pool-card[data-id="cand-1"]');
  const runOkTest = async () => {
    card1().querySelector('button[data-action=test]').click();
    gates.at(-1).resolve(okProbe('cand-1'));
    await tick();
    assert.equal(card1().querySelector('.pool-card-status').dataset.tone, 'success');
    assert.equal(card1().querySelector('.pool-test-report').hidden, false);
  };
  const assertInvalidated = label => {
    assert.equal(card1().querySelector('.pool-card-status').textContent, '', `${label} must clear test status`);
    assert.equal(card1().querySelector('.pool-test-report').hidden, true, `${label} must hide old test report`);
  };

  const edits = [
    ['reasoningEffort', () => {
      const s = card1().querySelector('select[data-field="reasoningEffort"]');
      s.value = 'high';
      s.onchange();
    }],
    ['base', () => {
      const i = card1().querySelector('input[data-field="base"]');
      i.value = 'https://other.test/v1';
      i.oninput();
    }],
    ['protocol', () => {
      const s = card1().querySelector('select[data-field="protocol"]');
      s.value = 'chat';
      s.onchange();
    }],
    ['model', () => {
      const i = card1().querySelector('input[data-field="model"]');
      i.value = 'gpt-5-mini';
      i.oninput();
    }],
    ['apiKey', () => {
      const i = card1().querySelector('input[data-field="apiKey"]');
      i.value = 'sk-new-secret';
      i.oninput();
    }],
    ['systemPrompt', () => {
      const p = ui.view.querySelector('textarea[aria-describedby]');
      p.value = '改后的提示词';
      p.oninput();
    }],
  ];
  for (const [name, applyEdit] of edits) {
    await runOkTest();
    applyEdit();
    assertInvalidated(name);
  }

  card1().querySelector('button[data-action=test]').click();
  const staleEditGate = gates.at(-1);
  const modelInput = card1().querySelector('input[data-field="model"]');
  modelInput.value = 'gpt-5-edited';
  modelInput.oninput();
  assert.equal(card1().querySelector('button[data-action=test]').disabled, false);

  card1().querySelector('button[data-action=test]').click();
  const freshGate = gates.at(-1);
  staleEditGate.resolve(okProbe('cand-1'));
  await tick();
  assert.equal(card1().querySelector('button[data-action=test]').disabled, true, 'stale reply must not clear newer test');
  assert.equal(card1().querySelector('.pool-test-report').hidden, true);
  freshGate.resolve(okProbe('cand-1'));
  await tick();
  assert.equal(card1().querySelector('.pool-card-status').dataset.tone, 'success');

  card1().querySelector('button[data-action=test]').click();
  const staleDeleteGate = gates.at(-1);
  card1().querySelector('button[aria-label="删除候选 1"]').click();
  [...ui.view.querySelectorAll('.pool-undo button')].find(b => b.textContent === '撤销删除').click();
  staleDeleteGate.resolve(okProbe('cand-1'));
  await tick();
  assertInvalidated('delete+undo');

  card1().querySelector('button[data-action=test]').click();
  const reorderGate = gates.at(-1);
  card1().querySelector('button[aria-label="下移候选 1"]').click();
  reorderGate.resolve(okProbe('cand-1'));
  await tick();
  const cardsAfterMove = [...ui.view.querySelectorAll('.pool-card')];
  assert.equal(cardsAfterMove[1].dataset.id, 'cand-1');
  assert.equal(cardsAfterMove[1].querySelector('.pool-card-status').dataset.tone, 'success');
  assert.equal(cardsAfterMove[0].querySelector('.pool-card-status').textContent, '');
});
