import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { knowledgeToolName } from '../assistant-tools.mjs';
import { problem } from '../http-errors.mjs';
import { responder } from '../reply.mjs';
import { routeDurableWebIntent } from '../web-intent-routing.mjs';
import { fixture as modelProtocolFixture, packet, pairedKnowledgeEvidence } from './knowledge-handoff-fixture.mjs';

const documentId = 'a'.repeat(32);
const origin = 'https://chat.example.test';
const quote = '青榆温室育苗托盘在西侧水槽清洗。';
const manualQuestion = '青榆温室的育苗托盘在哪里清洗？请引用值班手册。';
const reference = { document_id: documentId, ordinal: 1, fingerprint: 'b'.repeat(64) };
const chat = content => Response.json({ choices: [{ message: { content }, finish_reason: 'stop' }] });

function fixture(question, runtime = { evidence: assert.fail, validateEvidence: assert.fail }, {
  authorizedThread = true, account = { status: 'active', credential_version: 3 }, viewer = { assertLive() {} }, afterThread,
} = {}) {
  const [accountId, threadId, id] = Array.from({ length: 3 }, () => randomUUID());
  const controller = new AbortController();
  const job = { accountId, request: { id, threadId, mode: null, attempt: 1, question }, signal: controller.signal };
  const auth = { viewer, credentialVersion: 3 };
  const current = { attempt: 1, status: 'running' };
  const queries = [];
  const store = { knowledge: runtime, answer: assert.fail, pool: {
    async connect() {
      return {
        async query(sql, params) {
          queries.push(sql);
          if (/^(?:BEGIN|COMMIT|ROLLBACK|SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY)$/u.test(sql)) return {};
          if (/FROM console_accounts/u.test(sql)) {
            assert.deepEqual(params, [accountId]);
            return { rows: [{ passLive: true, ...account }] };
          }
          if (/FROM web_requests/u.test(sql)) {
            const [owner, thread, request, attempt, status] = params;
            assert.deepEqual([owner, thread, request], [accountId, threadId, id]);
            return { rows: attempt === current.attempt && status === current.status ? [{}] : [] };
          }
          assert.match(sql, /FROM web_threads/u);
          assert.deepEqual(params, [accountId, threadId]);
          afterThread?.(controller);
          return { rows: authorizedThread ? [{}] : [] };
        },
        release() {},
      };
    },
  } };
  const route = (settings = { mode: 'model' }, identity = auth) => routeDurableWebIntent(store, settings, job, identity);
  return { route, store, queries, job, auth, controller, current };
}

function modelFixture(t, store, respond) {
  const base = 'https://intent-fixture.invalid/v1';
  const traffic = [];
  t.mock.method(globalThis, 'fetch', async (url, { body }) => {
    assert.equal(url, base + '/chat/completions');
    const wire = JSON.parse(body);
    traffic.push(wire);
    const current = wire.messages.at(-1).content;
    const material = current.startsWith('{') ? JSON.parse(current) : null;
    assert.equal(Array.isArray(material?.prior), false, 'Ordinary durable chat dispatched a classifier');
    return respond(wire, material);
  });
  store.answer = (reply, ...args) => responder({ reply }, { LLM_BASE_URL: base, LLM_MODEL: 'fixture', knowledge: store.knowledge })(...args);
  return traffic;
}

function answerOptions(job, { knowledgeHandoff }) {
  const { signal, modelSession, budget } = job.modelTurn;
  return { webSearch: true, includeKnowledge: true, knowledgeHandoff, signal, modelSession, generationBudget: budget };
}

function selectKnowledge(wire, question) {
  assert.equal(wire.messages.at(-1).content, question);
  assert.ok(wire.tools.some(tool => tool.function.name === knowledgeToolName));
  return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [{
    id: 'knowledge', type: 'function', function: { name: knowledgeToolName, arguments: '{}' },
  }] } }] });
}

async function consultAndCite(t, protocol, travelDemo, question, text) {
  const runtime = {
    travelDemo,
    travelStep: assert.fail,
    evidence: t.mock.fn(async () => ({
      citations: [{ url: `/v1/documents/${documentId}/chunks/1`, ordinal: 1, text, filename: '值班手册.md' }],
      references: [reference],
    })),
    validateEvidence: t.mock.fn(async () => true),
  };
  const { route, queries, job } = fixture(question, runtime);
  const draft = `${text}[S1]`;
  let offers;
  const traffic = modelProtocolFixture(t, protocol, runtime, (wire, index) => {
    const messages = traffic.messages(wire);
    if (index === 0) {
      assert.equal(messages.at(-1).content, question);
      offers = traffic.tools(wire);
      assert.ok(offers.includes(knowledgeToolName));
      return packet(protocol, '', [{ id: 'knowledge', name: knowledgeToolName, args: '{}' }], { stream: false });
    }
    if (index === 1) {
      assert.deepEqual(pairedKnowledgeEvidence(messages, protocol, 'knowledge'), [{ id: 'S1', excerpt: text }]);
      assert.deepEqual(traffic.tools(wire), ['calculate']);
      return packet(protocol, draft, [], { stream: false });
    }
    const material = JSON.parse(messages.at(-1).content);
    assert.equal(material.question, question);
    assert.equal(material.draft, draft);
    const verdict = { policy: 'PASS', evidence: 'SUPPORTED', issue: '', sourceIds: ['S1'], needsSearch: false, query: '',
      requirements: [{ fact: '手册中的依据', status: 'SUPPORTED', answer: draft, proof: [{ id: 'S1', quote: text }] }] };
    return packet(protocol, JSON.stringify(verdict), [], { stream: false });
  });

  const selected = await route();
  assert.equal(typeof selected.knowledgeHandoff.assertAccess, 'function');
  const answer = await traffic.answer(question, [], undefined, answerOptions(job, selected));
  assert.ok(answer.startsWith(`${text}[1]`));
  assert.ok(answer.includes(`${origin}/?citation=${documentId}:1&start=0&end=${text.length}`));
  assert.equal(runtime.evidence.mock.callCount(), 1);
  assert.equal(runtime.validateEvidence.mock.callCount(), 3);
  for (const call of runtime.validateEvidence.mock.calls) assert.deepEqual(call.arguments.slice(0, 2), [[reference], question]);
  assert.equal(traffic.count(), 3);
  assert.equal(job.modelTurn.budget.snapshot().model_calls, 3);
  assert.equal(job.request.mode, null);
  assert.doesNotMatch(queries.join('\n'), /active_console_travel_bindings|FROM travel_|UPDATE|INSERT/u);
  return { answer, offers };
}

for (const protocol of ['chat', 'responses']) {
  test(`${protocol} ordinary offers and reviewed citations are identical with the travel demo on and off`, async t => {
    for (const [question, text] of [
      [manualQuestion, quote],
      ['根据手册查出差错原因', '差错原因为右侧传感器松动。'],
      ['帮我把出差翻译为英文', '术语表将出差译为 business trip。'],
      ['出差前帮我算一下19乘以17', '乘法示例：19 乘以 17 为 323。'],
      ['出差住宿报销标准是什么？', '出差住宿费按已批准的预算报销。'],
      ['出差住宿发票丢了怎么办？', '住宿发票丢失后应向酒店索取复印件。'],
      ['介绍差旅政策', '差旅安排须在出发前获得批准。'],
      ['帮我查询出差前准备事项', '出差前应确认行程及紧急联系人。'],
      ['请帮我处理这段文字：出差报销', '术语表使用“出差费用报销”作为规范表述。'],
      ['帮我处理一下表格里的字段名称：差旅报销', '模板字段名为“差旅报销金额”。'],
      ['请帮我处理标题为差旅报销', '文档标题为“差旅费用报销流程”。'],
      ['请帮我处理标题为北京市差旅报销', '标题统一使用“北京市差旅报销说明”。'],
      ['请帮我处理标题为霁云港新区差旅报销', '目录使用“霁云港新区差旅报销”这一标题。'],
      ['请帮我处理文字：上周去霁云港新区出差的报销', '编辑手册建议保留实际出差日期和发生地点。'],
      ['请帮我处理这段话：酒店发票补办', '手册使用“住宿发票补办”作为小节标题。'],
      ['帮我补办字段：登机牌', '旧模板中的“登机牌”字段对应凭证编号。'],
      ['请帮我生成一份说明，帮我处理表格字段：差旅报销', '模板中的“差旅报销”字段以元为单位。'],
    ]) {
      const samples = [];
      for (const enabled of [false, true]) {
        await t.test(`demo ${enabled}: ${question}`, async sub => {
          samples.push(await consultAndCite(sub, protocol, enabled, question, text));
        });
      }
      assert.deepEqual(samples[1], samples[0]);
    }
  });
}

test('natural knowledge without matching evidence refuses before an ungrounded completion', async t => {
  const question = '请按已上传手册核对育苗室门牌号。';
  const evidence = t.mock.fn(async () => ({ citations: [], references: [] }));
  const { route, store, job } = fixture(question, { evidence, validateEvidence: assert.fail });
  const traffic = modelFixture(t, store, (wire, material) => {
    if (!material) return selectKnowledge(wire, question);
    assert.match(material.draft, /知识库中未找到依据/u);
    assert.deepEqual(material.evidence, []);
    return chat(JSON.stringify({ policy: 'PASS', evidence: 'INSUFFICIENT_EVIDENCE', issue: '缺少资料',
      sourceIds: [], needsSearch: false, query: '', requirements: [{ fact: '门牌号', status: 'MISSING_EVIDENCE', proof: [] }] }));
  });
  const selected = await route();
  await assert.rejects(store.answer({ mode: 'model' }, question, [], undefined, answerOptions(job, selected)),
    { status: 422, message: /知识库中未找到依据/u });
  assert.equal(evidence.mock.callCount(), 1);
  assert.equal(traffic.length, 2);
});

test('an ordinary calculation keeps the model mode and uses the existing calculator', async t => {
  const question = '请用计算工具算 19×17。';
  const { route, store, job } = fixture(question);
  const settings = { mode: 'model' };
  const traffic = modelFixture(t, store, ({ messages, tools }) => {
    assert.ok(tools.some(tool => tool.function?.name === 'calculate'));
    const result = messages.find(message => message.role === 'tool');
    assert.equal(tools.some(tool => tool.function.name === knowledgeToolName), !result);
    if (result) {
      const { ok, data } = JSON.parse(result.content);
      assert.equal(ok, true);
      assert.equal(data.result, 323);
      return chat(`计算结果：${data.result}`);
    }
    return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [{
      id: 'calc', type: 'function', function: { name: 'calculate', arguments: JSON.stringify({ expression: '19*17' }) },
    }] } }] });
  });

  const selected = await route(settings);
  assert.equal(await store.answer(settings, question, [], undefined, answerOptions(job, selected)), '计算结果：323');
  assert.equal(traffic.length, 2);
});

test('strict configured knowledge, explicit modes and knowledge prefixes retain their existing routing', async () => {
  for (const [question, configured, requested] of [
    ['你好', 'knowledge', null],
    [manualQuestion, 'knowledge', 'model'],
    [manualQuestion, 'model', 'knowledge'],
    [manualQuestion, 'model', 'model'],
    ['/kb 温室值班地点？', 'model', null],
    ['查知识库：温室值班地点？', 'model', null],
  ]) {
    const { route, job, queries } = fixture(question);
    job.request.mode = requested;
    assert.deepEqual(await route({ mode: configured }), {});
    assert.ok(queries.some(sql => sql.includes('FROM web_requests')));
  }
  const unavailable = fixture(manualQuestion, {});
  const unauthenticated = fixture(manualQuestion);
  assert.deepEqual(await unavailable.route(), {});
  assert.ok(unavailable.queries.some(sql => sql.includes('FROM web_requests')));
  await assert.rejects(unauthenticated.route(undefined, null), { status: 401 });
  assert.deepEqual(unauthenticated.queries, []);
});

test('ordinary durable routing prepares one unused model turn without a classifier or travel storage', async () => {
  for (const [travelDemo, travelStep] of [[false, assert.fail], [true, undefined]]) {
    const { route, job, queries, controller } = fixture('好的，帮我办理一下。',
      { travelDemo, travelStep, evidence: assert.fail, validateEvidence: assert.fail });
    assert.equal(typeof (await route()).knowledgeHandoff.assertAccess, 'function');
    assert.equal(job.modelTurn.budget.snapshot().model_calls, 0);
    assert.equal(job.modelTurn.modelSession.pinned, false);
    assert.equal(job.request.mode, null);
    assert.equal(job.semanticCheckpoint, undefined);
    assert.equal(queries.length, 6);
    assert.doesNotMatch(queries.join('\n'), /travel_|FOR UPDATE|INSERT|UPDATE/u);
    const stopped = new DOMException('Stopped', 'AbortError');
    controller.abort(stopped);
    assert.equal(job.modelTurn.signal.reason, stopped);
  }
});

test('unrelated policies, ordinary actions and acknowledgments skip the enabled travel classifier', async () => {
  for (const question of [
    '我们公司的年假制度是怎样的？',
    '报销办公设备需要哪些凭证？',
    '麻烦帮我处理一下这段代码。',
    '好的，谢谢。',
  ]) {
    const { route, job, queries } = fixture(question, { travelDemo: true, travelStep: assert.fail, evidence: assert.fail });
    assert.equal(typeof (await route()).knowledgeHandoff.assertAccess, 'function');
    assert.equal(job.modelTurn.budget.snapshot().model_calls, 0);
    assert.doesNotMatch(queries.join('\n'), /active_console_travel_bindings|FROM travel_|UPDATE|INSERT/u);
  }
});

test('durable handoff rejects stale credentials, restricted accounts and foreign threads independently of the subscriber', async () => {
  for (const [options, status] of [
    [{ account: { status: 'disabled', credential_version: 3 } }, 401],
    [{ account: { status: 'active', credential_version: 4 } }, 401],
    [{ account: { status: 'active', credential_version: 3, must_change_password: true } }, 403],
    [{ authorizedThread: false }, 404],
  ]) await assert.rejects(fixture('你好', undefined, options).route(), { status });
  const expired = { status: 'active', credential_version: 3, passLive: false };
  await assert.rejects(fixture('你好', undefined, { account: expired }).route(),
    { status: 401, details: { code: 'TEMPORARY_ACCESS_EXPIRED' } });
  const account = { status: 'active', credential_version: 3 };
  const revoked = fixture('你好', undefined, { account, viewer: { assertLive() { throw problem(401, '请登录账号'); } } });
  const { knowledgeHandoff } = await revoked.route();
  await knowledgeHandoff.assertAccess();
  account.credential_version++;
  await assert.rejects(knowledgeHandoff.assertAccess(), { status: 401 });
});

test('a cancellation during authorization prevents handoff admission', async () => {
  const cancelled = new DOMException('Stopped', 'AbortError');
  const { route } = fixture('你好', undefined, { afterThread: controller => controller.abort(cancelled) });
  await assert.rejects(route(), error => error === cancelled);
});

test('without a knowledge runtime, dispatch and delivery require the admitted attempt and its expected status', async () => {
  const { route, job, current, store } = fixture('你好');
  delete store.knowledge;
  job.request.mode = 'model';
  assert.deepEqual(await route(), {});
  const { assertAccess } = job.authority;
  await assert.rejects(assertAccess(undefined, 'completed'), { status: 409 });
  current.status = 'completed';
  await assertAccess(undefined, 'completed');
  await assert.rejects(assertAccess(), { status: 409 });
  current.attempt++;
  await assert.rejects(assertAccess(undefined, 'completed'), { status: 409 });
});

test('durable access locks the account, thread and exact attempt in the caller’s save transaction', async t => {
  const { route, job, queries } = fixture('你好');
  const { knowledgeHandoff } = await route();
  const query = t.mock.fn(async (sql, params) => {
    if (sql.includes('FROM web_requests')) {
      assert.match(sql, /FOR UPDATE$/u);
      assert.deepEqual(params, [job.accountId, job.request.threadId, job.request.id, 1, 'running']);
      return { rows: [{}] };
    }
    assert.match(sql, /FOR SHARE$/u);
    if (sql.includes('FROM console_accounts')) {
      assert.deepEqual(params, [job.accountId]);
      return { rows: [{ status: 'active', credential_version: 3, passLive: true }] };
    }
    assert.match(sql, /FROM web_threads/u);
    assert.deepEqual(params, [job.accountId, job.request.threadId]);
    return { rows: [{}] };
  });
  await knowledgeHandoff.assertAccess({ query });
  assert.equal(query.mock.callCount(), 3);
  assert.equal(queries.length, 6);
});
