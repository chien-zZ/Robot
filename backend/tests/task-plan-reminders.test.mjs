import assert from 'node:assert/strict';
import test from 'node:test';
import { taskPlanName } from '../task-plan.mjs';
import { toolLoop } from '../tool-loop.mjs';
import { fixture, packet } from './knowledge-handoff-fixture.mjs';

const code = 'R-00000000-0000-4000-8000-000000000001';
const relativeCreate = '十分钟后提醒我提交材料。';
const absoluteCreate = '在2099年5月1日上午十点提醒我提交材料。';
const relativeChange = '把提醒 ' + code + ' 改到明天上午十点。';
const absoluteChange = '把提醒 ' + code + ' 改到2099年5月1日上午十点。';
const directList = '查看我的提醒列表。';
const cancel = '取消提醒 ' + code + '。';
const step = (id, capability, dependsOn = []) => ({
  id, capability, dependsOn, goal: '准备所需信息', inputs: [], criterion: '所需信息可核对',
});
const clock = step('clock', 'get_current_time');
const read = step('read', 'calculate');
const list = step('list', 'list_reminders');
const create = step('create', 'create_reminder');
const change = step('change', 'reschedule_reminder', ['list']);
const urls = ['one', 'two', 'three', 'four'].map(path => 'https://example.test/' + path);
const urlReads = urls.map((_, index) => step('page-' + index, 'read_url'));
const pages = '请读取 ' + urls.join(' ');

const cases = [
  [relativeCreate, [create], false],
  [relativeCreate, [clock, create], false],
  [relativeCreate, [step('create', 'create_reminder', ['clock']), read, clock], true],
  [relativeChange, [list, change], false],
  [relativeChange, [clock, step('list', 'list_reminders', ['clock']), change], true],
  [absoluteCreate, [create], true],
  [absoluteChange, [list, change], true],
  [absoluteCreate, [create, step('next', 'calculate', ['create'])], false],
  [absoluteCreate, [create, step('again', 'create_reminder')], false],
  [directList, [list, step('next', 'calculate', ['list'])], false],
  [directList, [list, read], true],
  [cancel, [list, step('cancel', 'cancel_reminder', ['list'])], true],
  [cancel, [list, step('cancel', 'cancel_reminder', ['list']), step('next', 'calculate', ['cancel'])], false],
  [pages, urlReads.slice(0, 3), true],
  [pages, urlReads, false],
];

for (const protocol of ['chat', 'responses']) {
  test(`${protocol} bounds distinct URL and no-input calls when read reuse is disabled`, async t => {
    const run = t.mock.fn(() => assert.fail('Task planning dispatched a reminder'));
    const readUrl = t.mock.fn(() => assert.fail('Task planning fetched a URL'));
    const execute = t.mock.fn(() => assert.fail('Task planning dispatched an external tool'));
    const validateProposal = t.mock.fn(async () => {});
    const name = 'mcp_' + 'a'.repeat(32);
    const parameterized = 'mcp_' + 'b'.repeat(32);
    const external = (name, properties) => ({
      definition: { type: 'function', name, parameters: { type: 'object', properties, additionalProperties: false } },
      effect: 'read', external: true, managesAttempts: true, execute,
    });
    const mcpTurn = { offers: [external(name, {}), external(parameterized, { label: { type: 'string' } })], validateProposal };
    const oneUrl = '请读取 https://example.test/one HTTPS://EXAMPLE.TEST:443/one#section';
    const twoUrls = '请读取 ' + urls.slice(0, 2).join(' ');
    const cancelOnce = [list, step('cancel', 'cancel_reminder', ['list'])];
    const cancelTwice = [list, step('again', 'list_reminders'), step('cancel', 'cancel_reminder', ['list', 'again'])];
    const noInput = step('probe', name);
    const twoNoInput = [noInput, step('again', name)];
    const source = '请拟定资料比对步骤。';
    const cases = [
      [oneUrl, urlReads.slice(0, 1), false, true],
      [oneUrl, urlReads.slice(0, 2), false, false],
      [twoUrls, urlReads.slice(0, 2), false, true],
      [oneUrl, urlReads.slice(0, 2), true, true],
      [cancel, cancelOnce, false, true],
      [cancel, cancelTwice, false, false],
      [cancel, cancelTwice, true, true],
      [source, [noInput], false, true],
      [source, twoNoInput, false, false],
      [source, twoNoInput, true, true],
      [source, [step('probe', parameterized), step('again', parameterized)], false, true],
    ];
    const model = fixture(t, protocol, undefined, (body, index) => {
      const [, steps] = cases[index];
      assert.ok(steps.every(({ capability }) => model.tools(body).includes(capability)));
      const graph = { goal: '拟定步骤', steps, missing: [] };
      return packet(protocol, '', [{ name: taskPlanName, id: 'proposal', args: JSON.stringify(graph) }]);
    });
    for (const [question, steps, reuseReads, accepted] of cases) {
      const decisions = [];
      const options = { webSearch: true, turn: {}, toolLoop: toolLoop({ reuseReads }), reminderSession: { run }, readUrl, mcpTurn,
        onTaskPlan: decision => { decisions.push(decision.plan); } };
      const reply = model.answer(question, [], undefined, options);
      if (accepted) {
        assert.match(await reply, /任务建议（尚未执行）/u);
        assert.deepEqual(decisions.map(plan => plan.steps), [steps]);
      } else {
        await assert.rejects(reply, /未能生成有效的任务建议/u);
        assert.deepEqual(decisions, []);
      }
    }
    assert.deepEqual(validateProposal.mock.calls.map(({ arguments: [counts] }) => [...counts]),
      [[[name, 1]], [[name, 2]], [[parameterized, 2]]]);
    assert.equal(model.count(), cases.length);
    assert.equal(run.mock.callCount(), 0);
    assert.equal(readUrl.mock.callCount(), 0);
    assert.equal(execute.mock.callCount(), 0);
  });

  test(`${protocol} validates reminder prerequisites, terminal success and URL limits without writes or reads`, async t => {
    const run = t.mock.fn(() => assert.fail('Task planning dispatched a reminder'));
    const readUrl = t.mock.fn(() => assert.fail('Task planning fetched a URL'));
    const model = fixture(t, protocol, undefined, (body, index) => {
      const [, steps] = cases[index];
      assert.ok(steps.every(({ capability }) => model.tools(body).includes(capability)));
      const graph = { goal: '拟定步骤', steps, missing: [] };
      return packet(protocol, '', [{ name: taskPlanName, id: 'proposal', args: JSON.stringify(graph) }]);
    });
    const reviewed = [];
    const options = { webSearch: true, turn: {}, reminderSession: { run }, readUrl,
      onTaskPlan: decision => { reviewed.push(decision.plan); } };
    for (const [question, steps, accepted] of cases) {
      const before = reviewed.length;
      const response = model.answer(question, [], undefined, options);
      if (accepted) {
        assert.match(await response, /任务建议（尚未执行）/u);
        assert.deepEqual(reviewed.at(-1).steps, steps);
        assert.equal(reviewed.length, before + 1);
      } else {
        await assert.rejects(response, /未能生成有效的任务建议/u);
        assert.equal(reviewed.length, before);
      }
    }
    assert.equal(model.count(), cases.length);
    assert.equal(run.mock.callCount(), 0);
    assert.equal(readUrl.mock.callCount(), 0);
  });
}
