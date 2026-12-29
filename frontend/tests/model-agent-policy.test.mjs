import assert from 'node:assert/strict';
import test from 'node:test';
import { model } from '../src/model.js';
import { json, setupView, tick } from './execution-test-helpers.mjs';

const AGENT_POLICY_BOUNDS = {
  toolBatches: [1, 16],
  toolDispatches: [1, 48],
  toolDispatchesPerTool: [1, 48],
  consecutiveFailures: [1, 12],
  invalidArgumentsPerTool: [1, 12],
  generationRequests: [2, 24],
  timeoutMs: [1000, 300000],
};

const DEFAULT_AGENT_POLICY = {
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

const SAMPLE_POOL = [
  {
    id: 'cand-1', label: '主用 DeepSeek', base: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat', protocol: 'chat', reasoningEffort: 'none',
    webSearch: false, enabled: true, hasKey: true,
  },
  {
    id: 'cand-2', label: '备选 OpenAI', base: 'https://api.openai.com/v1',
    model: 'gpt-4.1', protocol: 'responses', reasoningEffort: 'low',
    webSearch: true, enabled: true, hasKey: true,
  },
];

test('全局智能体策略回显全部 9 项配置、动态读取边界、保存与重开持久化并保持候选顺序不变', async t => {
  const ui = setupView(t);
  let stored = {
    revision: 3,
    mode: 'model',
    text: '收到',
    systemPrompt: '保持简洁',
    pool: SAMPLE_POOL,
    agentPolicy: { ...DEFAULT_AGENT_POLICY },
    agentPolicyBounds: AGENT_POLICY_BOUNDS,
  };
  const savedBodies = [];
  globalThis.fetch = async (url, options) => {
    if (!options?.method) return json(stored);
    assert.equal(url, '/api/model/save');
    const body = JSON.parse(options.body);
    savedBodies.push(body);
    stored = {
      ...stored,
      revision: stored.revision + 1,
      mode: body.mode,
      text: body.text,
      systemPrompt: body.systemPrompt ?? stored.systemPrompt,
      pool: body.pool.map(item => ({ ...item, hasKey: true })),
      agentPolicy: { ...stored.agentPolicy, ...body.agentPolicy },
    };
    return json(stored);
  };

  await model(ui);

  const summary = ui.view.querySelector('.policy-summary-bar');
  assert.match(summary.textContent, /工具 8 批/);
  assert.match(summary.textContent, /总派发 20 次/);
  assert.match(summary.textContent, /单工具 10 次/);
  assert.match(summary.textContent, /安全复用：开/);
  assert.match(summary.textContent, /有据收尾：开/);

  const field = name => ui.view.querySelector(`[data-policy-field="${name}"]`);
  assert.equal(field('toolBatches').min, '1');
  assert.equal(field('toolBatches').max, '16');
  assert.equal(field('generationRequests').min, '2');
  assert.equal(field('generationRequests').max, '24');
  assert.equal(field('timeoutMs').min, '1000');
  assert.equal(field('timeoutMs').max, '300000');

  const updates = {
    toolBatches: '6',
    toolDispatches: '12',
    toolDispatchesPerTool: '15',
    consecutiveFailures: '4',
    invalidArgumentsPerTool: '3',
    generationRequests: '14',
    timeoutMs: '95000',
  };
  for (const [key, value] of Object.entries(updates)) {
    const input = field(key);
    input.value = value;
    input.oninput();
  }
  // Effective per-tool limit notes constraint when toolDispatchesPerTool > toolDispatches
  assert.match(summary.textContent, /单工具 12 次（受总量约束）/);
  assert.match(summary.textContent, /时限 95 秒/);

  field('toolDispatchesPerTool').value = '7';
  field('toolDispatchesPerTool').oninput();
  field('reuseReads').checked = false;
  field('reuseReads').onchange();
  field('finalizeWithEvidence').checked = false;
  field('finalizeWithEvidence').onchange();

  ui.view.querySelector('button[type=submit]').click();
  await tick();

  assert.equal(savedBodies.length, 1);
  assert.deepEqual(savedBodies[0].agentPolicy, {
    toolBatches: 6,
    toolDispatches: 12,
    toolDispatchesPerTool: 7,
    consecutiveFailures: 4,
    invalidArgumentsPerTool: 3,
    generationRequests: 14,
    timeoutMs: 95000,
    reuseReads: false,
    finalizeWithEvidence: false,
  });
  assert.deepEqual(savedBodies[0].pool.map(item => item.id), ['cand-1', 'cand-2']);
  assert.equal(ui.view.querySelector('.model-feedback').dataset.tone, 'success');

  // Reopen model settings and confirm saved values round-trip cleanly
  ui.view.replaceChildren();
  await model(ui);
  assert.equal(field('toolBatches').value, '6');
  assert.equal(field('toolDispatches').value, '12');
  assert.equal(field('toolDispatchesPerTool').value, '7');
  assert.equal(field('consecutiveFailures').value, '4');
  assert.equal(field('invalidArgumentsPerTool').value, '3');
  assert.equal(field('generationRequests').value, '14');
  assert.equal(field('timeoutMs').value, '95000');
  assert.equal(field('reuseReads').checked, false);
  assert.equal(field('finalizeWithEvidence').checked, false);
  assert.match(ui.view.querySelector('.policy-summary-bar').textContent, /安全复用：关 · 有据收尾：关/);
});

test('智能体策略覆盖本地边界校验、服务端 422 定位、409 版本冲突重载及双网页模式持久化', async t => {
  const ui = setupView(t);
  let reloaded = 0;
  ui.reload = () => { reloaded += 1; };
  const saveResponses = [
    () => json({ message: '智能体策略字段无效。', field: 'agentPolicy.generationRequests' }, 422),
    () => json({ message: '智能体策略结构无效。', field: 'agentPolicy' }, 422),
    () => json({ message: '设置已被更新，请刷新后重试' }, 409),
    body => json({
      revision: 2,
      mode: body.mode,
      text: body.text,
      systemPrompt: '',
      pool: SAMPLE_POOL,
      agentPolicy: DEFAULT_AGENT_POLICY,
      agentPolicyBounds: AGENT_POLICY_BOUNDS,
    }),
  ];
  const sentBodies = [];
  globalThis.fetch = async (url, options) => {
    if (!options?.method) {
      return json({
        revision: 1, mode: 'model', text: '收到', systemPrompt: '',
        pool: SAMPLE_POOL, agentPolicy: DEFAULT_AGENT_POLICY, agentPolicyBounds: AGENT_POLICY_BOUNDS,
      });
    }
    assert.equal(url, '/api/model/save');
    const body = JSON.parse(options.body);
    sentBodies.push(body);
    return saveResponses.shift()(body);
  };

  await model(ui);
  const details = ui.view.querySelector('.model-policy-details');
  const batches = ui.view.querySelector('[data-policy-field="toolBatches"]');
  const gen = ui.view.querySelector('[data-policy-field="generationRequests"]');
  const saveBtn = ui.view.querySelector('button[type=submit]');
  const feedback = ui.view.querySelector('.model-feedback');
  const policyStatus = ui.view.querySelector('#agent-policy-status');

  // Client validation out of server bounds opens details, marks aria-invalid, does not POST
  assert.equal(details.open, false);
  batches.value = '99';
  batches.oninput();
  saveBtn.click();
  await tick();
  assert.equal(sentBodies.length, 0);
  assert.equal(details.open, true);
  assert.equal(batches.getAttribute('aria-invalid'), 'true');
  assert.equal(batches.getAttribute('aria-describedby'), 'agent-policy-status');
  assert.match(policyStatus.textContent, /1–16/);

  // Fix value clears invalid state
  batches.value = '8';
  batches.oninput();
  assert.equal(batches.getAttribute('aria-invalid'), null);
  assert.equal(policyStatus.textContent, '');

  // Server 422 on agentPolicy.generationRequests auto-opens details & focuses input
  details.open = false;
  saveBtn.click();
  await tick();
  assert.equal(details.open, true);
  assert.equal(gen.getAttribute('aria-invalid'), 'true');
  assert.equal(document.activeElement, gen);
  assert.equal(policyStatus.textContent, '智能体策略字段无效。');

  // Server 422 on top-level agentPolicy
  gen.value = '10';
  gen.oninput();
  saveBtn.click();
  await tick();
  assert.equal(policyStatus.textContent, '智能体策略结构无效。');

  // Server 409 shows reload action
  saveBtn.click();
  await tick();
  assert.equal(feedback.dataset.tone, 'error');
  assert.match(feedback.textContent, /设置已被更新/);
  const reloadBtn = [...feedback.querySelectorAll('button')].find(btn => btn.textContent === '重新加载');
  assert.ok(reloadBtn);
  reloadBtn.click();
  assert.equal(reloaded, 1);

  // Switching between model and knowledge keeps Agent policy visible and submits agentPolicy
  const modeSelect = ui.view.querySelector('select');
  modeSelect.value = 'knowledge';
  modeSelect.onchange();
  assert.equal(ui.view.querySelector('.model-policy-section').hidden, false);
  saveBtn.click();
  await tick();
  assert.equal(sentBodies.at(-1).mode, 'knowledge');
  assert.equal(Object.hasOwn(sentBodies.at(-1), 'agentPolicy'), true);
});

test('智能体策略响应字段缺失或边界格式异常时拒绝伪造默认值并清理加载态', async t => {
  const ui = setupView(t);
  globalThis.fetch = async () => json({
    revision: 1, mode: 'model', text: '收到', systemPrompt: '', pool: SAMPLE_POOL,
    agentPolicy: { ...DEFAULT_AGENT_POLICY },
    agentPolicyBounds: { toolBatches: [1, 16] },
  });
  await assert.rejects(() => model(ui), /边界返回格式异常/);
  assert.equal(ui.view.children.length, 0);
});
