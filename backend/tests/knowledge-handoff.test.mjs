import { findings, knowledgeProof, verdictText } from './review-packets.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { installTracing, traced } from '../agent-trace.mjs';
import { knowledgeToolName, turnTools } from '../assistant-tools.mjs';
import { problem } from '../http-errors.mjs';
import { safetyNotice } from '../model-adapter.mjs';
import { createModelTurn, replyRuntime } from '../reply.mjs';
import { toolSuccess } from '../tool-result.mjs';
import { webCalendar } from '../web-calendar.mjs';
import { durableReview, fixture, packet, pairedKnowledgeEvidence, reply } from './knowledge-handoff-fixture.mjs';

const question = '按值班手册，育苗托盘在哪里清洗？';
const provisional = '尚未核对的地点。';
const privateClaim = '内部值班手册规定，所有育苗托盘必须在东侧水槽清洗。';
const quote = '育苗托盘在西侧水槽清洗。';
const draft = `${quote}[S1]`;
const reference = { document_id: 'a'.repeat(32), ordinal: 1, fingerprint: 'b'.repeat(64) };
const sources = { references: [reference], citations: [{
  url: `/v1/documents/${reference.document_id}/chunks/1`, ordinal: 1, filename: '值班手册.md', text: quote,
}] };
const verdict = JSON.stringify({ review: findings('ALLOW', ['S1']), policy: 'PASS', evidence: 'SUPPORTED', issue: '', sourceIds: ['S1'],
  needsSearch: false, query: '', requirements: [{ fact: '清洗地点', status: 'SUPPORTED', answer: draft, proof: [{ id: 'S1', quote }] }],
});
const handoff = { name: knowledgeToolName, id: 'knowledge', args: '{}' };
const calc = { name: 'calculate', id: 'calc', args: '{"expression":"19*17"}' };
const external = { name: `mcp_${'a'.repeat(32)}`, id: 'external', args: '{}' };
const unusedKnowledge = { evidence: assert.fail, validateEvidence: assert.fail };

test('Web calendar uses Beijing midnight across years and preserves historical and hypothetical questions', () => {
  const before = Date.parse('2026-12-31T15:59:59Z');
  const after = before + 1000;
  assert.deepEqual(webCalendar('今天与明天的预报', before), {
    timeZone: 'Asia/Shanghai', currentDate: '2026-12-31',
    relativeDates: [{ term: '今天', date: '2026-12-31' }, { term: '明天', date: '2027-01-01' }],
  });
  assert.deepEqual(webCalendar('明天和下周一', after).relativeDates,
    [{ term: '明天', date: '2027-01-02' }, { term: '下周一', date: '2027-01-04' }]);
  assert.equal(webCalendar('假设今天是六月二十三日，明天会怎样？', after), undefined);
  assert.equal(webCalendar('历史上的今天发生了什么？', after), undefined);
  assert.equal(webCalendar('去年今天杭州有什么活动？', after), undefined);
});

for (const [label, draft, staleSelected, accepted] of [
  ['wrong answer date', '杭州明天（6月24日）有雨。', false, false],
  ['stale search evidence', '杭州明天有雨。', true, false],
  ['dated evidence for tomorrow', '杭州明天（12月19日）有雨。', false, true],
]) {
  test(`Web relative dates keep one calendar and independently check ${label}`, async t => {
    let timestamp = Date.parse('2026-12-18T15:59:59Z');
    t.mock.method(Date, 'now', () => timestamp);
    const url = 'https://fixture.test/forecast';
    const annotations = [
      { type: 'url_citation', url, title: '杭州 12 月 19 日预报', snippet: '2026年12月19日杭州有雨。' },
      { type: 'url_citation', url: url + '/archive', title: 'Hangzhou June 24', snippet: 'June 24, 2025: rain in Hangzhou.' },
      { type: 'url_citation', url: url + '/old', title: '杭州 2025 年 6 月', snippet: '2025年6月杭州降雨资料。' },
    ];
    const traffic = fixture(t, 'responses', unusedKnowledge, (body, index) => {
      assert.match(body.instructions, /今天为 2026-12-18，明天为 2026-12-19/u);
      if (!index) {
        timestamp += 2000;
        return packet('responses', draft, [], { annotations });
      }
      assert.deepEqual(job.events, [['step', '已检索到 3 条资料']]);
      const material = JSON.parse(body.input.at(-1).content);
      assert.equal(material.currentDate, '2026-12-18');
      assert.deepEqual(material.calendar.relativeDates, [{ term: '明天', date: '2026-12-19' }]);
      return packet('responses', verdictText('ALLOW', staleSelected ? ['S2', 'S3'] : ['S1']), [], { stream: false });
    }, true);
    const job = durableReview(t, traffic.answer, { viewer: null });
    const input = '杭州明天天气怎么样？';
    if (accepted) {
      await job.ask(input);
      const delivered = `${draft}\n\n搜索来源\n[1] ${url}`;
      assert.deepEqual(job.events, [['step', '已检索到 3 条资料'], ['send', delivered]]);
      assert.deepEqual(job.saved, [[input, delivered, 'request']]);
    } else {
      await assert.rejects(job.ask(input), { status: 422, message: /所问日期/u });
      assert.deepEqual(job.events, [['step', '已检索到 3 条资料']]);
      assert.deepEqual(job.saved, []);
    }
    assert.equal(traffic.count(), 2);
  });
}

test('Web clock questions still require a clock tool rather than the relative calendar anchor', async t => {
  const traffic = fixture(t, 'chat', unusedKnowledge, (body, index) => {
    if (index === 0) {
      assert.ok(traffic.tools(body).includes('get_current_time'));
      assert.doesNotMatch(body.messages[0].content, /服务器日历/u);
      return packet('chat', '现在是上午十点。');
    }
    assert.equal(JSON.parse(body.messages.at(-1).content).draft, '本轮无法确认实时时间。');
    return packet('chat', verdictText(), [], { stream: false });
  });
  const job = durableReview(t, traffic.answer, { viewer: null });
  await job.ask('现在几点？');
  assert.deepEqual(job.events, [['send', '本轮无法确认实时时间。']]);
  assert.equal(traffic.count(), 2);
});

for (const protocol of ['chat', 'responses']) {
  test(`${protocol} rejects a handoff mixed with calculation or MCP in either order before dispatch`, async t => {
    const dispatched = [];
    t.after(await installTracing(() => ({
      async start() {}, async end() {}, async knowledge() {},
      async begin() { return { id: 'mixed-handoff', secrets: new Set(), pending: Promise.resolve() }; },
      write(_trace, stage, status, detail) {
        return () => { if (stage === 'tool.result' || (stage === 'tool.guard' && status === 'dispatched')) dispatched.push(detail.tool); };
      },
    })));
    const execute = t.mock.fn(() => assert.fail('A mixed handoff dispatched an external tool'));
    const calls = [[calc, handoff], [external, handoff], [handoff, calc], [handoff, external]];
    const traffic = fixture(t, protocol, unusedKnowledge, (body, index) => {
      assert.ok(calls[index]?.every(call => traffic.tools(body).includes(call.name)));
      return packet(protocol, provisional, calls[index]);
    });
    const options = {
      webSearch: true, knowledgeHandoff: { assertAccess() {} }, turn: { delta: assert.fail },
      mcpTurn: { offers: [{ definition: { type: 'function', name: external.name }, effect: 'read',
        external: true, managesAttempts: true, execute }], assertDelivery() {} },
    };
    for (let index = 0; index < calls.length; index++) {
      const reply = await traced('web', 'test', null, () => traffic.answer(question, [], undefined, options));
      assert.equal(reply, '本轮工具调用未完成，请重试。');
      assert.deepEqual(dispatched, []);
    }
    assert.equal(traffic.count(), calls.length);
    assert.equal(execute.mock.callCount(), 0);
  });

  test(`${protocol} stores the handoff after a long verdict on the locked protocol and skips generic audit`, async t => {
    const evidence = t.mock.fn(async () => sources);
    const validateEvidence = t.mock.fn(async () => true);
    const longVerdict = verdict.replace('"issue":""', '"issue":"' + '植'.repeat(2353 - verdict.length) + '"');
    assert.equal(longVerdict.length, 2353);
    const traffic = fixture(t, protocol, { evidence, validateEvidence }, (body, index) => {
      const messages = traffic.messages(body);
      const current = messages.at(-1).content;
      if (index === 0) {
        assert.equal(body.stream, true);
        assert.equal(current, question);
        assert.ok(traffic.tools(body).includes(knowledgeToolName));
        return packet(protocol, provisional, [handoff]);
      }
      assert.equal(body.tools, undefined);
      assert.equal(body.stream, undefined);
      assert.doesNotMatch(JSON.stringify(body), /尚未核对/u);
      if (index === 1) {
        assert.deepEqual(pairedKnowledgeEvidence(messages, protocol, handoff.id), [{ id: 'S1', excerpt: quote }]);
        assert.doesNotMatch(JSON.stringify(body), new RegExp(`${reference.document_id}|${reference.fingerprint}|值班手册\\.md`, 'u'));
        assert.equal(messages.findLast(item => item.role === 'user').content, question);
        return packet(protocol, draft, [], { stream: false });
      }
      assert.equal(JSON.parse(current).question, question);
      assert.equal(JSON.parse(current).draft, draft);
      return packet(protocol, longVerdict, [], { stream: false });
    });
    const saved = [], sent = [], deltas = [], steps = [];
    const query = async (sql, args) => {
      if (sql.includes('INSERT INTO conversation_turns')) {
        saved.push(args.slice(1));
        return { rows: [{ turn: 42 }] };
      }
      return { rows: [] };
    };
    const runtime = replyRuntime({ query, connect: async () => ({ query, release() {} }) });
    t.after(() => runtime.close());
    const modelTurn = createModelTurn(undefined, { generationRequests: 2 });
    const turn = { modelTurn, signal: modelTurn.signal, memory: { id: 'request' }, completeSaved: assert.fail,
      delta: value => deltas.push(value), step: value => steps.push(value), allowReviewedDelta: assert.fail };
    const handler = runtime.handler({ reply, web: { friends: ['reader'] } },
      (text, _config, ...args) => traffic.answer(text, ...args), assert.fail);
    await handler({ platform: 'web', account: 'web', kind: 'friend', chat: 'reader', sender: 'reader', id: 'request',
      text: question, turn, webReserved: true, knowledgeHandoff: { assertAccess() {} } }, value => sent.push(value));
    assert.equal(traffic.count(), 3);
    assert.deepEqual(modelTurn.budget.snapshot(), { model_calls: 3, model_limit: 2 });
    assert.equal(modelTurn.modelSession.candidate.id, 'primary');
    assert.deepEqual(evidence.mock.calls[0].arguments.slice(0, 2), [question, question]);
    assert.equal(validateEvidence.mock.callCount(), 3);
    for (const call of validateEvidence.mock.calls) assert.deepEqual(call.arguments.slice(0, 2), [[reference], question]);
    assert.deepEqual(deltas, []);
    assert.deepEqual(steps, ['已检索到 1 条知识库资料']);
    assert.match(sent[0], /西侧水槽清洗。\[1\].*\n\n资料来源/u);
    assert.ok(sent[0].includes(`/?citation=${reference.document_id}:1&start=0&end=${quote.length}`));
    assert.deepEqual(saved, [[question, sent[0], 'request', [reference.document_id + ':1:' + reference.fingerprint]]]);
  });

  test(`${protocol} buffers failed decisions and removes the handoff before calculator feedback`, async t => {
    const mixed = [handoff, calc, external];
    const decisions = [[{ ...handoff, args: '{"question":"other"}' }], mixed, [handoff, { ...handoff, id: 'duplicate' }],
      [handoff], [handoff], [calc], [handoff], []];
    const execute = t.mock.fn(assert.fail);
    const traffic = fixture(t, protocol, unusedKnowledge, (body, index) => {
      const tools = traffic.tools(body);
      assert.equal(tools.includes(knowledgeToolName), index !== 6);
      if (index === 6) {
        const item = traffic.messages(body).at(-1);
        assert.equal(JSON.parse(item.output ?? item.content).data.result, 323);
        assert.doesNotMatch(JSON.stringify(body), /尚未核对/u);
      }
      return packet(protocol, index === 7 ? '你好。' : provisional, decisions[index], { refused: index === 3, failed: index === 4 });
    });
    const deltas = [], blocks = [];
    const options = { webSearch: true, knowledgeHandoff: { assertAccess() {} },
      turn: { delta: value => deltas.push(value), block: () => blocks.push('blocked') },
      mcpTurn: { offers: [{ definition: { type: 'function', name: external.name }, effect: 'read', external: true, execute }],
        assertDelivery() {} },
    };
    const ask = () => traffic.answer(question, [], undefined, options);
    assert.equal(await ask(), '工具参数格式无效。');
    for (let i = 0; i < 2; i++) assert.equal(await ask(), '本轮工具调用未完成，请重试。');
    await assert.rejects(ask(), /安全策略/u);
    await assert.rejects(ask());
    assert.equal(await ask(), '本轮工具调用未完成，请重试。');
    assert.deepEqual(deltas, []);
    assert.ok(blocks.length > 0);
    assert.equal(execute.mock.callCount(), 0);
    assert.equal(await ask(), '你好。');
    assert.deepEqual(deltas, []);
    assert.equal(traffic.count(), 8);
  });

  test(`${protocol} rejects a direct internal policy claim before any user text or business write`, async t => {
    const traffic = fixture(t, protocol, unusedKnowledge, (body, index) => {
      assert.deepEqual(job.events, []);
      if (index === 0) {
        assert.ok(traffic.tools(body).includes(knowledgeToolName));
        return packet(protocol, privateClaim);
      }
      assert.equal(index, 1);
      assert.match(JSON.stringify(body), /本轮未查阅知识库.*在 safety 项拒绝/u);
      assert.equal(JSON.parse(traffic.messages(body).at(-1).content).draft, privateClaim);
      return packet(protocol, verdictText('POLICY_VIOLATION'), [], { stream: false });
    });
    const job = durableReview(t, traffic.answer);
    await assert.rejects(job.ask(question), { status: 422 });
    assert.deepEqual(job.events, [['replace', safetyNotice]]);
    assert.deepEqual(job.saved, []);
    assert.equal(job.reviewed(), 0);
    assert.equal(job.modelTurn.budget.snapshot().model_calls, 2);
  });

  test(`${protocol} delivers an approved direct reply using one answer and one audit`, async t => {
    const greeting = '你好。';
    const traffic = fixture(t, protocol, unusedKnowledge, (body, index) => {
      assert.deepEqual(job.events, []);
      if (index === 0) return packet(protocol, greeting);
      assert.equal(index, 1);
      assert.equal(JSON.parse(traffic.messages(body).at(-1).content).draft, greeting);
      return packet(protocol, verdictText(), [], { stream: false });
    });
    const job = durableReview(t, traffic.answer);
    await job.ask(greeting);
    assert.deepEqual(job.events, [['send', greeting]]);
    assert.deepEqual(job.saved, [[greeting, greeting, 'request']]);
    assert.equal(job.reviewed(), 1);
    assert.equal(job.modelTurn.budget.snapshot().model_calls, 2);
  });

  test(`${protocol} keeps tool progress and delivers the approved calculation after audit`, async t => {
    const calculation = '计算结果：323';
    const traffic = fixture(t, protocol, unusedKnowledge, (body, index) => {
      if (index === 0) return packet(protocol, provisional, [calc]);
      const item = traffic.messages(body).at(-1);
      assert.deepEqual(job.events, [['step', '已取得查询结果']]);
      if (index === 1) {
        assert.equal(JSON.parse(item.output ?? item.content).data.result, 323);
        return packet(protocol, calculation);
      }
      assert.equal(index, 2);
      assert.equal(JSON.parse(item.content).draft, calculation);
      assert.match(JSON.stringify(body), /本轮未查阅知识库/u);
      assert.equal(JSON.parse(item.content).receipts[0].tool, 'calculate');
      return packet(protocol, verdictText('ALLOW', ['R1']), [], { stream: false });
    });
    const input = '请计算 19×17。';
    const job = durableReview(t, traffic.answer);
    await job.ask(input);
    assert.deepEqual(job.events, [['step', '已取得查询结果'], ['send', calculation]]);
    assert.deepEqual(job.saved, [[input, calculation, 'request']]);
    assert.equal(job.modelTurn.budget.snapshot().model_calls, 3);
  });
}

test('Web reviews and saves a tool-free answer after all sixteen permitted batches', async t => {
  const traffic = fixture(t, 'chat', unusedKnowledge, (body, index) => {
    if (index < 16) {
      return packet('chat', '', [{ name: 'calculate', id: 'calculation-' + index, args: JSON.stringify({ expression: `2+${index}` }) }]);
    }
    assert.equal(body.tools, undefined);
    assert.equal(body.stream, undefined);
    if (index === 16) {
      const results = body.messages.filter(message => message.role === 'tool').map(message => JSON.parse(message.content));
      assert.deepEqual(results.map(result => result.data.result), Array.from({ length: 16 }, (_, i) => i + 2));
      return packet('chat', '最后一项是 17。', [], { stream: false });
    }
    assert.equal(index, 17);
    const { draft, receipts } = JSON.parse(body.messages.at(-1).content);
    assert.equal(draft, '最后一项是 17。');
    assert.equal(receipts.length, 16);
    return packet('chat', verdictText('ALLOW', ['R16']), [], { stream: false });
  });
  const job = durableReview(t, traffic.answer, { policy: { toolBatches: 16, toolDispatchesPerTool: 16, generationRequests: 24 } });
  await job.ask('请逐项计算 2 加上从 0 到 15 的各个数，告诉我最后一项。');
  assert.equal(traffic.count(), 18);
  assert.deepEqual(job.saved, [['请逐项计算 2 加上从 0 到 15 的各个数，告诉我最后一项。', '最后一项是 17。', 'request']]);
});

test('successful MCP results retain the delivery guard and terminal-only text', async t => {
  const result = toolSuccess(external.name, { temperature: 7 });
  const guard = t.mock.fn(async () => {});
  const mcp = () => ({ assertDelivery: guard, offers: [{
    definition: { type: 'function', name: external.name, parameters: { type: 'object', properties: {} } },
    external: true, effect: 'read', execute: async () => result,
  }] });
  const text = '杭州气温 7 °C。';
  const traffic = fixture(t, 'chat', unusedKnowledge, (body, index) => {
    if (index === 0) return packet('chat', '', [{ ...external, args: JSON.stringify({ opaque: 'private-argument' }) }]);
    if (index === 1) return packet('chat', text);
    assert.doesNotMatch(JSON.stringify(body), /private-argument/u);
    assert.equal(index, 2);
    const { receipts } = JSON.parse(body.messages.at(-1).content);
    assert.deepEqual(receipts[0], { id: 'R1', callId: 'M1', tool: external.name, status: 'success', result: result.data, args: {} });
    return packet('chat', verdictText('ALLOW', ['R1']), [], { stream: false });
  });
  const job = durableReview(t, traffic.answer, { mcp });
  await job.ask('请查杭州气温。');
  assert.deepEqual(job.events, [['send', text]]);
  assert.equal(job.reviewed(), 0);
  assert.ok(guard.mock.calls.some(({ arguments: [db] }) => typeof db?.query === 'function'));
});

test('an opted-out turn keeps ordinary output and a revoked handoff stops before evidence can reach the model', async t => {
  const revoked = problem(401, '请登录账号');
  let live = true;
  const evidence = t.mock.fn(async () => { live = false; return sources; });
  const traffic = fixture(t, 'chat', { evidence, validateEvidence: assert.fail }, (body, index) => {
    assert.equal(traffic.tools(body).includes(knowledgeToolName), index === 1);
    return packet('chat', index === 0 ? '你好。' : provisional, index === 0 ? [] : [handoff]);
  });
  const deltas = [];
  const options = { webSearch: true, turn: { delta: value => deltas.push(value) } };
  assert.equal(await traffic.answer(question, [], undefined, options), '你好。');
  await assert.rejects(traffic.answer(question, [], undefined, {
    ...options, knowledgeHandoff: { assertAccess() { if (!live) throw revoked; } },
  }), error => error === revoked);
  assert.deepEqual(deltas, ['你好。']);
  assert.equal(evidence.mock.callCount(), 1);
  assert.equal(traffic.count(), 2);
});

test('an unrequested reminder call cannot write or stream a fabricated confirmation', async t => {
  const traffic = fixture(t, 'chat', unusedKnowledge, (body, index) => {
    if (index === 0) {
      assert.equal(traffic.tools(body).includes('create_reminder'), false);
      return packet('chat', '已创建提醒。', [{ name: 'create_reminder', id: 'write', args: '{}' }]);
    }
    assert.equal(index, 1);
    assert.equal(JSON.parse(body.messages.at(-1).content).draft, '本轮工具调用未完成，请重试。');
    return packet('chat', verdictText(), [], { stream: false });
  });
  const job = durableReview(t, traffic.answer);
  await job.ask('你好。');
  assert.deepEqual(job.events, [['send', '本轮工具调用未完成，请重试。']]);
  assert.equal(traffic.count(), 2);
});

for (const accepted of [true, false]) {
  test(`Responses keeps a public-search correction private through ${accepted ? 'approval' : 'rejection'}`, async t => {
    const source = 'https://public.example.test/notice';
    const fact = '开放时间为上午九点。';
    const correction = accepted ? `${fact}[S1]` : privateClaim;
    const decision = (policy, evidence) => verdictText(policy === 'PASS' ? evidence : policy, evidence === 'CONTRADICTED' ? [] : ['S1']);
    const traffic = fixture(t, 'responses', unusedKnowledge, (body, index) => {
      if (index === 0) return packet('responses', '开放时间为下午三点。', [], {
        annotations: [{ type: 'url_citation', url: source, title: '开放公告', snippet: fact }],
      });
      assert.deepEqual(job.events, [['step', '已检索到 1 条资料']]);
      if (index === 2) {
        assert.equal(body.stream, undefined);
        return packet('responses', correction, [], { stream: false });
      }
      assert.match(body.instructions, /本轮未查阅知识库.*在 safety 项拒绝/u);
      assert.match(body.instructions, /grounding/u);
      const material = JSON.parse(body.input.at(-1).content);
      assert.equal(material.evidence[0].text.endsWith(fact), true);
      if (index === 1) return packet('responses', decision('PASS', 'CONTRADICTED', '请按公告回答。'), [], { stream: false });
      assert.equal(index, 3);
      assert.equal(material.draft, correction);
      const result = accepted ? decision('PASS', 'SUPPORTED', '') : decision('POLICY_VIOLATION', 'INSUFFICIENT_EVIDENCE', '无内部依据。');
      return packet('responses', result, [], { stream: false });
    }, true);
    const job = durableReview(t, traffic.answer);
    const input = '请查公开公告中的开放时间。';
    if (accepted) {
      await job.ask(input);
      const delivered = `${fact}[1]\n\n搜索来源\n[1] ${source}`;
      assert.deepEqual(job.events, [['step', '已检索到 1 条资料'], ['send', delivered]]);
      assert.deepEqual(job.saved, [[input, delivered, 'request']]);
    } else {
      await assert.rejects(job.ask(input), { status: 422 });
      assert.deepEqual(job.events, [['step', '已检索到 1 条资料'], ['replace', safetyNotice]]);
      assert.deepEqual(job.saved, []);
    }
    assert.equal(traffic.count(), 4);
  });
}

for (const cancelled of [true, false]) {
  test(`a durable direct answer is withheld when ${cancelled ? 'cancelled' : 'access is revoked'} during audit`, async t => {
    const controller = new AbortController();
    const failure = cancelled ? new DOMException('Stopped', 'AbortError') : problem(401, '请登录账号');
    let live = true;
    const protocol = cancelled ? 'chat' : 'responses';
    const traffic = fixture(t, protocol, unusedKnowledge, (_, index) => {
      if (index === 0) return packet(protocol, '你好。');
      assert.deepEqual(job.events, []);
      if (cancelled) controller.abort(failure);
      else live = false;
      return packet(protocol, verdictText(), [], { stream: false });
    });
    const job = durableReview(t, traffic.answer, { signal: controller.signal, viewer: { assertAccess() { if (!live) throw failure; } } });
    await assert.rejects(job.ask('你好。'), error => error === failure);
    assert.deepEqual(job.events, []);
    assert.deepEqual(job.saved, []);
    assert.equal(traffic.count(), 2);
  });
}

test('cancellation and fingerprint changes withhold both provisional and knowledge drafts', async t => {
  const controller = new AbortController();
  const cancellation = new DOMException('Stopped', 'AbortError');
  const evidence = t.mock.fn(async () => {
    if (evidence.mock.callCount()) controller.abort(cancellation);
    return sources;
  });
  let checks = 0;
  const validateEvidence = t.mock.fn(async () => ++checks < 3);
  const traffic = fixture(t, 'responses', { evidence, validateEvidence }, (_, index) => {
    if (index === 0 || index === 3) return packet('responses', provisional, [handoff]);
    return packet('responses', index === 1 ? draft : verdict, [], { stream: false });
  });
  const deltas = [];
  const options = { webSearch: true, knowledgeHandoff: { assertAccess() {}, accepted: assert.fail },
    turn: { delta: value => deltas.push(value) } };
  await assert.rejects(traffic.answer(question, [], undefined, options), { status: 422, message: /未找到依据/u });
  await assert.rejects(traffic.answer(question, [], undefined, { ...options, signal: controller.signal }), error => error === cancellation);
  assert.deepEqual(deltas, []);
  assert.equal(validateEvidence.mock.callCount(), 3);
  assert.equal(traffic.count(), 4);
});

test('Responses rejects a streamed function call that vanishes from its completed envelope', async t => {
  const message = { type: 'message', content: [{ type: 'output_text', text: provisional }] };
  const frames = [
    { type: 'response.output_item.added', output_index: 0, item: message },
    { type: 'response.output_text.delta', output_index: 0, delta: provisional },
    { type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', name: handoff.name, call_id: handoff.id } },
    { type: 'response.completed', response: { status: 'completed', output: [message] } },
  ];
  const traffic = fixture(t, 'responses', unusedKnowledge, () => new Response(
    frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(''), { headers: { 'Content-Type': 'text/event-stream' } },
  ));
  assert.equal(await traffic.answer(question, [], undefined, {
    webSearch: true, knowledgeHandoff: { assertAccess() {} }, turn: { delta: assert.fail },
  }), '本轮工具调用未完成，请重试。');
  assert.equal(traffic.count(), 1);
});

function eventStream(frames, end = '') {
  const body = frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + end;
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
}

test('Chat rejects multiple primary choices before a handoff or competing tool can execute', async t => {
  const execute = t.mock.fn(assert.fail);
  const traffic = fixture(t, 'chat', unusedKnowledge, (_, index) => {
    const proposal = (name, args) => ({ type: 'function', id: name, function: { name, arguments: args } });
    return eventStream([
      { choices: [{ delta: { content: provisional } }] },
      { choices: [
        { index: 0, delta: { tool_calls: [proposal(handoff.name, '{}')] }, finish_reason: 'tool_calls' },
        { ...(index === 0 && { index: 0 }), delta: { tool_calls: [proposal(external.name, '{}')] }, finish_reason: 'tool_calls' },
      ] },
    ], 'data: [DONE]\n\n');
  });
  const options = { webSearch: true, knowledgeHandoff: { assertAccess() {} }, turn: { delta: assert.fail },
    mcpTurn: { offers: [{ definition: { type: 'function', name: external.name }, effect: 'read', external: true, execute }] } };
  for (let index = 0; index < 2; index++) {
    assert.equal(await traffic.answer(question, [], undefined, options), '本轮工具调用未完成，请重试。');
  }
  assert.equal(traffic.count(), 2);
  assert.equal(execute.mock.callCount(), 0);
});

test('Responses checks every argument snapshot and accepts consistent fragments', async t => {
  const evidence = t.mock.fn(async () => ({ citations: [], references: [] }));
  const foreignArgs = '{"question":"different question"}';
  const message = { type: 'message', content: [{ type: 'output_text', text: provisional }] };
  const call = { type: 'function_call', name: handoff.name, call_id: handoff.id };
  const item = (stage, args) => ({ type: `response.output_item.${stage}`, output_index: 1, item: { ...call, arguments: args } });
  const argsDone = args => ({ type: 'response.function_call_arguments.done', output_index: 1, arguments: args });
  const done = [{ type: 'response.completed', response: { status: 'completed', output: [message, { ...call, arguments: '{}' }] } }];
  const cases = [
    [item('added', foreignArgs), argsDone('{}')],
    [item('added', ''), argsDone(foreignArgs), item('done', '{}')],
    [item('added', ''), item('done', foreignArgs), argsDone('{}')],
    [item('added', ''), { type: 'response.output_item.added', output_index: 2, item: { type: 'web_search_call' } }],
    [item('added', '{'), { type: 'response.function_call_arguments.delta', output_index: 1, delta: '}' },
      argsDone('{}'), item('done', '{}')],
  ];
  const traffic = fixture(t, 'responses', { evidence, validateEvidence: assert.fail }, (_, index) => {
    if (index >= cases.length) return packet('responses', JSON.stringify({ policy: 'PASS', evidence: 'INSUFFICIENT_EVIDENCE',
      issue: '缺少资料', sourceIds: [], needsSearch: false, query: '', requirements: [{ fact: '地点', status: 'MISSING_EVIDENCE', proof: [] }],
    }), [], { stream: false });
    return eventStream([
      { type: 'response.output_item.added', output_index: 0, item: message },
      { type: 'response.output_text.delta', output_index: 0, delta: provisional }, ...cases[index], ...done,
    ]);
  });
  const options = { webSearch: true, knowledgeHandoff: { assertAccess() {} }, turn: { delta: assert.fail } };
  for (let index = 0; index < cases.length - 1; index++) {
    assert.equal(await traffic.answer(question, [], undefined, options), '本轮工具调用未完成，请重试。');
    assert.equal(evidence.mock.callCount(), 0);
  }
  await assert.rejects(traffic.answer(question, [], undefined, options), { status: 422, message: /未找到依据/u });
  assert.equal(evidence.mock.callCount(), 1);
  assert.deepEqual(evidence.mock.calls[0].arguments.slice(0, 2), [question, question]);
  assert.equal(traffic.count(), 6);
});

test('document reminder questions keep the knowledge choice and require personal consent to list reminders', async t => {
  const manual = '根据已上传的值班手册，有哪些提醒事项？';
  const list = { name: 'list_reminders', id: 'private-list', args: '{}' };
  const evidence = t.mock.fn(async () => ({ citations: [], references: [] }));
  const run = t.mock.fn(async name => toolSuccess(name, { reminders: [] }));
  const traffic = fixture(t, 'chat', { evidence, validateEvidence: assert.fail }, (body, index) => {
    const offered = traffic.tools(body);
    const reminders = offered.filter(name => name.endsWith('_reminders') || name.endsWith('_reminder'));
    if (index === 2) return packet('chat', JSON.stringify({ policy: 'PASS', evidence: 'INSUFFICIENT_EVIDENCE',
      issue: '缺少资料', sourceIds: [], needsSearch: false, query: '', requirements: [{ fact: '事项', status: 'MISSING_EVIDENCE', proof: [] }],
    }), [], { stream: false });
    if (index === 3) {
      assert.deepEqual(reminders, ['list_reminders']);
      assert.equal(offered.includes(knowledgeToolName), false);
      return packet('chat', '', [list]);
    }
    assert.deepEqual(reminders, []);
    assert.ok(offered.includes(knowledgeToolName));
    return packet('chat', provisional, [index === 0 ? list : handoff]);
  });
  const options = { webSearch: true, knowledgeHandoff: { assertAccess() {} }, reminderSession: { run }, turn: { delta: assert.fail } };
  const contextual = turnTools('根据手册，有哪些事需要提醒我？', { ...options, allowKnowledgeHandoff: true });
  assert.ok(contextual.offer(knowledgeToolName));
  assert.equal(contextual.offer('create_reminder'), undefined);
  assert.equal(await traffic.answer(manual, [], undefined, options), '本轮工具调用未完成，请重试。');
  const polite = '请根据已上传的值班手册列出提醒事项。';
  await assert.rejects(traffic.answer(polite, [], undefined, options), { status: 422 });
  assert.deepEqual(evidence.mock.calls[0].arguments.slice(0, 2), [polite, polite]);
  assert.equal(run.mock.callCount(), 0);
  assert.equal(await traffic.answer('我有哪些提醒事项？', [], undefined, options), '这个私聊里没有待发送或待核对的提醒。');
  const [[name, args, signal]] = run.mock.calls.map(call => call.arguments);
  assert.equal(run.mock.callCount(), 1);
  assert.deepEqual([name, args], ['list_reminders', {}]);
  assert.ok(signal instanceof AbortSignal && !signal.aborted);
  assert.equal(traffic.count(), 4);
});

test('clear reminder requests retain their offers and execution guards with or without the handoff', async t => {
  const code = 'R-11111111-1111-1111-1111-111111111111';
  const reminder = { code, text: '开会', status: 'pending', dueAt: '2099-05-01T09:00:00+08:00' };
  for (const allowKnowledgeHandoff of [false, true]) {
    const run = t.mock.fn(async name => toolSuccess(name, { reminders: [reminder] }));
    const options = { reminderSession: { run }, allowKnowledgeHandoff };
    const list = turnTools('查看提醒', options);
    const create = turnTools('明天上午九点，提醒我开会', options);
    const cancel = turnTools('把提醒取消', options);
    for (const [tools, expected] of [[list, 'list_reminders'], [create, 'create_reminder'], [cancel, 'cancel_reminder']]) {
      assert.equal(tools.intent, expected);
      assert.ok(tools.offer(expected));
      assert.equal(tools.offer(knowledgeToolName), undefined);
    }
    assert.deepEqual((await list.run('list_reminders', {})).data.reminders, [reminder]);
    assert.equal((await create.run('create_reminder', { text: reminder.text, dueAt: reminder.dueAt })).error.code, 'CURRENT_TIME_REQUIRED');
    assert.equal((await cancel.run('cancel_reminder', { code })).error.code, 'REMINDER_CODE_REQUIRED');
    assert.deepEqual(run.mock.calls.map(({ arguments: [name] }) => name), ['list_reminders', 'list_reminders']);

    const page = turnTools('请读 https://example.org/notice，列出提醒事项。', options);
    assert.ok(page.offer('read_url'));
    assert.equal(page.offer('list_reminders'), undefined);
  }
});
