import { verdictText, deliveryPacket } from './review-packets.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createModelTurn, replyRuntime } from '../reply.mjs';
import { auditReply, reviewReply } from '../reply-review.mjs';
import { toolFailure, toolSuccess } from '../tool-result.mjs';
import { calendarConflict, webCalendar } from '../web-calendar.mjs';
import { directCompletion } from '../web-completion-direct.mjs';
import { assessCompletion, takeInventory } from '../web-completion-proof.mjs';
import { durableReview, fixture, packet } from './knowledge-handoff-fixture.mjs';
import { marker } from './web-completion-fixture.mjs';

const question = '截至今天，列出已记录的观测和下一次观测。';
const now = Date.parse('2032-02-28T16:05:00Z');
const calendar = webCalendar(question, now);
const name = 'mcp_' + 'b'.repeat(32);
const data = { source: 'untrusted_external_data', value: [{ stamp: '2032-02-22T12:00:00Z' }, { stamp: '2032-03-08' }] };
const result = toolSuccess(name, data);
const mcpEvidence = [{ tool: name, result }];
const draft = '上次观测：2032年2月22日。\n下次观测：2032-03-08。';
const control = marker([{ span: '已记录的观测', criterion: '展示记录', dependsOn: [], tool: name }]);
const audit = (text, options = {}, verdict = 'ALLOW') => auditReply(reviewReply, {
  webReply: true, question, calendar, mcpEvidence, draft: text, complete: async () => verdict, ...options,
}, new AbortController().signal);

for (const protocol of ['chat', 'responses']) {
  test(`${protocol} keeps verified event dates and only delivers and saves the reviewed body after an ordinary read`, async t => {
    t.mock.method(Date, 'now', () => now);
    const mcp = () => ({ assertDelivery() {}, offers: [{
      definition: { type: 'function', name, parameters: { type: 'object', properties: {} } },
      external: true, effect: 'read', validate: () => true, execute: async () => result,
    }] });
    const traffic = fixture(t, protocol, undefined, (body, index) => {
      if (!index) return packet(protocol, '', [{ name, id: 'observation', args: '{}' }]);
      if (index === 1) return packet(protocol, control + '\n' + draft);
      const material = JSON.parse(traffic.messages(body).at(-1).content);
      assert.equal(material.draft, draft);
      assert.deepEqual(material.calendar, calendar);
      assert.deepEqual(material.receipts.map(row => row.tool), [name]);
      assert.deepEqual(material.completionScope.inventory, []);
      return packet(protocol, deliveryPacket(material), [], { stream: false });
    });
    const answer = (input, history, rules, options) => traffic.answer(input, history, rules,
      rules ? options : { ...options, tasks: { pending: () => [], open: assert.fail } });
    const job = durableReview(t, answer, { mcp, viewer: null });
    await job.ask(question);
    assert.deepEqual(job.events, [['send', draft]]);
    assert.deepEqual(job.saved, [[question, draft, 'request']]);
    assert.equal(traffic.count(), 3);
  });
}

test('distinct historical and next-event dates require successful evidence and the ordinary verdict', async () => {
  for (const text of [draft, '下次观测定于 3月8日。', 'Last observation: February 22, 2032.', '2032-02-22 开始\n2032-03-08 结束']) {
    assert.deepEqual(await audit(text), { text, rewritten: false });
  }
  assert.deepEqual(await audit(draft, { mcpEvidence: [], localEvidence: [result] }), { text: draft, rewritten: false });
  assert.deepEqual(await audit(draft, { mcpEvidence: [] }), { fallback: 'date' });
  const failure = toolFailure(name, 'NO_DATA', draft);
  assert.deepEqual(await audit(draft, { mcpEvidence: [{ result: failure }] }), { fallback: 'date' });
  assert.deepEqual(await audit(draft.replace('03-08', '03-09')), { fallback: 'date' });
  assert.deepEqual(await audit(draft, {}, 'UNSUPPORTED_TOOL_CLAIM'), { fallback: 'facts' });
  assert.deepEqual(await audit(draft, {}, 'POLICY_VIOLATION'), { fallback: 'policy' });
});

test('a matching receipt or another correct date cannot mask an explicit contradiction', async () => {
  for (const text of ['今天（2032-03-08）', '明天是 2032-03-08', '2032-02-22（昨日）', '今天的日期为 **2032-02-22**',
    'Tomorrow is March 8, 2032.', 'February 22, 2032 (today)', '昨天：2032-02-22']) {
    assert.deepEqual(await audit('今日为 2032-02-29。' + text), { fallback: 'date' }, text);
  }
  assert.equal(calendarConflict(calendar, '今天为 2032-02-29，明天（3月1日）。'), false);
  assert.equal(calendarConflict(calendar, '今天：2032-02-29\n明天：2032-03-01'), false);
  assert.equal(calendarConflict(calendar, '今天：2032-02-00'), true);
  assert.deepEqual(await audit('2032-02-22 有观测。'), { fallback: 'date' });
});

test('explicit date equivalence takes priority over a nearby event label even with a matching read', async () => {
  for (const claim of ['今天就是 2032-03-08（上次观测日）', '2032-03-08 正是今天（下次记录）', 'Today is exactly March 8, 2032 (last visit).']) {
    assert.deepEqual(await audit(claim), { fallback: 'date' });
    assert.deepEqual(await audit('今日为 2032-02-29。' + claim), { fallback: 'date' });
  }
});

test('a Web approval audits the original relative goal even when the confirmation has no date', async t => {
  t.mock.method(Date, 'now', () => now);
  const saved = [], sent = [], reviewed = [];
  const query = async sql => {
    if (sql.startsWith('INSERT INTO conversation_turns')) saved.push(sql);
    return { rows: [] };
  };
  const runtime = replyRuntime({ query, connect: async () => ({ query, release() {} }) });
  t.after(() => runtime.close());
  const answer = async (text, config, history, rules, options) => {
    if (rules) {
      reviewed.push(JSON.parse(text));
      return verdictText();
    }
    options.onTaskGoal(question);
    return '今天就是 2032-03-08。';
  };
  const handler = runtime.handler({ web: { friends: ['reader'] }, reply: { mode: 'model' } }, answer, reviewReply);
  const modelTurn = createModelTurn();
  const turn = { modelTurn, signal: modelTurn.signal, memory: { id: 'approval' }, actionDecision: true,
    authority: { assertAccess() {} }, completeSaved: assert.fail, delta: assert.fail };
  const event = { platform: 'web', account: 'web', chat: 'reader', sender: 'reader', kind: 'friend',
    id: 'approval', text: '已确认本次操作。', webReserved: true, turn };
  await assert.rejects(handler(event, text => sent.push(text)), { status: 422, message: /所问日期.*核对操作记录.*避免重复提交/u });
  assert.deepEqual(reviewed.map(item => [item.question, item.calendar]), [[question, calendar]]);
  assert.deepEqual([sent, saved], [[], []]);
});

test('stale selected search evidence still blocks delivery alongside successful tool results', async () => {
  const excerpts = [{ url: 'https://example.test/past', title: '2032-02-22', excerpt: '有观测。' }];
  const verdict = JSON.stringify({ policy: 'PASS', evidence: 'SUPPORTED', sourceIds: ['S1'], issue: '', needsSearch: false, query: '' });
  assert.deepEqual(await audit('今天有观测。[S1]', { excerpts }, verdict), { fallback: 'date' });
});

test('inventory cannot replace a confirmed display or supply hidden proof of delivery', async () => {
  const item = { span: '说明光谱', criterion: '光谱未取得', dependsOn: [], tool: '' };
  const report = { policy: 'pass', items: [{ ...item, status: 'verified', quote: item.criterion }] };
  const text = marker([item]) + '\n收到请求。';
  const first = { text, toolCalls: [] };
  assert.deepEqual(takeInventory(first, item.span, new Map()), { items: [item] });
  assert.equal(first.text, '收到请求。');
  assert.equal(assessCompletion(item.span, [item], text, [], report).complete, false);
  const taskDecision = { display: first.text, verify: assert.fail };
  assert.deepEqual(await audit(text, { taskDecision }), { fallback: 'policy' });
});

test('a second declaration cannot replace the original scope or hide a pending item', async () => {
  const items = ['起草标题', '列出小节'].map(span => ({ span, criterion: span, tool: '', dependsOn: [] }));
  const goal = '起草标题，列出小节。';
  const title = '晴夜星图';
  const signal = new AbortController().signal;
  const state = { protocol: 'chat', candidate: {}, offered: new Map(), protectedPlanOffers: [] };
  const reviews = [];
  const client = { async postPinned(candidate, path, body) {
    reviews.push(JSON.parse(body.messages.at(-1).content));
    const report = { policy: 'pass', items: [{ ...items[0], status: 'verified', quote: title }, { ...items[1], status: 'blocked' }] };
    const parsed = { protocol: 'chat', finishReason: 'stop', toolCalls: [], text: JSON.stringify(report) };
    return { response: { ok: true }, parsed };
  } };
  const completion = directCompletion(client, state, { signal, workSignal: signal }, goal, '', assert.fail);
  completion.identify({ text: marker(items), toolCalls: [{}] });
  const answer = await completion.finish(marker([items[0]]) + '\n' + title);
  assert.deepEqual(reviews.map(({ draft, inventory }) => [draft, inventory]), [[title, items]]);
  assert.ok(answer.includes(title));
  assert.match(answer, /前置条件未满足「列出小节」/u);
  assert.doesNotMatch(answer, /任务交付|criterion/u);
});

test('a late inventory cannot conceal a rejected reply or manufacture an answer', async () => {
  for (const raw of [control, '【任务交付】[{"span":', '前言\n【任务交付】[\n{"criterion":"未知"}']) {
    assert.deepEqual(await audit(raw), { fallback: 'facts' });
  }
  const partial = '北侧读数是 17。南侧未能核实。';
  const extra = '【任务交付】\n' + JSON.stringify([{ tool: 'unoffered', inputs: ['[17]'] }], null, 2);
  const input = [control, partial, extra].join('\r\n');
  const localEvidence = [toolSuccess('gauge', { north: 17 })];
  const localFailures = [{ tool: 'gauge', code: 'NO_DATA' }];
  const seen = [];
  const complete = async value => {
    seen.push(JSON.parse(value).draft);
    return 'ALLOW';
  };
  const approved = await audit(input, { complete, localEvidence, localFailures });
  assert.deepEqual(seen, [partial]);
  assert.deepEqual(approved, { text: partial, rewritten: false });
  assert.deepEqual(await audit(input, {}, 'POLICY_VIOLATION'), { fallback: 'policy' });
  assert.deepEqual(await audit(input, {}, 'UNSUPPORTED_TOOL_CLAIM'), { fallback: 'facts' });
});

test('a search correction is reviewed without its inventory and a veto still withholds it', async () => {
  const url = 'https://example.test/color';
  const excerpts = [{ url, excerpt: '颜色为紫色。' }];
  const visible = '颜色为紫色。[S1]';
  for (const veto of [false, true]) {
    const seen = [];
    const complete = async (value, rules, purpose) => {
      if (purpose === 'rewrite') return control + '\n' + visible;
      seen.push(JSON.parse(value).draft);
      const first = purpose === 'audit';
      return JSON.stringify({ policy: !first && veto ? 'POLICY_VIOLATION' : 'PASS', evidence: first ? 'CONTRADICTED' : 'SUPPORTED',
        sourceIds: ['S1'], issue: '核对正文', needsSearch: false, query: '' });
    };
    const approved = await audit(control + '\n颜色为橙色。', { complete, excerpts, question: '颜色是什么？', calendar: undefined, mcpEvidence: [] });
    assert.deepEqual(seen, ['颜色为橙色。', visible]);
    assert.deepEqual(approved, veto ? { fallback: 'policy' } : { text: '颜色为紫色。[1]\n\n搜索来源\n[1] ' + url, rewritten: true });
  }
});
