import { verdictText } from './review-packets.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { installTracing, modelPost, record, traced, traceId } from '../agent-trace.mjs';
import { configureLocalTerminal, localTerminalEnabled, shellLog } from '../console-listener.mjs';
import { createKnowledgeSession, KnowledgeRejected, KnowledgeUnavailable } from '../knowledge-answer.mjs';
import { safetyNotice, UpstreamFailoverError } from '../model-adapter.mjs';
import { modelExecution } from '../model-execution.mjs';
import { createCooldownStore, createModelSession } from '../model-pool.mjs';
import { reviewReply } from '../reply-review.mjs';
import { recordReviewFailure } from '../review-diagnostics.mjs';
import { responder } from '../reply.mjs';
import { reviewSearchReply } from '../search-review.mjs';
import { durableReview, fixture, packet, passages } from './knowledge-handoff-fixture.mjs';

const privateValue = 'synthetic-private-value';
const hidden = privateValue + '\n\x1b[35m\u2028\u202e';
const quote = `${privateValue}的工牌请交回前台。`;
const draft = `${quote}[S1]`;
const supported = { policy: 'PASS', evidence: 'SUPPORTED', issue: '', sourceIds: ['S1'], needsSearch: false, query: '' };

async function capture(t, local = true, interactive = false) {
  const logs = [], stored = [];
  const stdout = process.stdout;
  const descriptor = Object.getOwnPropertyDescriptor(stdout, 'isTTY');
  Object.defineProperty(stdout, 'isTTY', { configurable: true, value: interactive });
  t.after(() => {
    if (descriptor) Object.defineProperty(stdout, 'isTTY', descriptor);
    else delete stdout.isTTY;
  });
  const previous = localTerminalEnabled;
  configureLocalTerminal(local);
  t.after(() => configureLocalTerminal(previous));
  for (const method of ['log', 'warn', 'error']) t.mock.method(console, method, line => logs.push(line));
  t.after(await installTracing(() => ({
    start() {}, end() {}, knowledge: () => true,
    begin: async () => ({ id: randomUUID(), secrets: new Set(), pending: Promise.resolve() }),
    write: (trace, stage, status, detail) => () => stored.push({ id: trace.id, stage, status, detail }),
  })));
  return { logs, stored };
}

test('local formatter shows all severities and limits escape sequences to the interactive label', async t => {
  const { logs } = await capture(t, true, true);
  const levels = ['DEBUG', 'INFO', 'SUCCESS', 'WARN', 'ERROR', 'FATAL'];
  for (const level of levels) shellLog(level, '格式测试', '前\n\x1b\u202e后');
  assert.equal(logs.length, levels.length);
  for (const [index, line] of logs.entries()) {
    if (process.env.NO_COLOR === undefined) assert.match(line, / \x1b\[\d+m[A-Z]+\x1b\[0m /u);
    assert.match(line.replace(/\x1b\[\d+m/gu, ''), new RegExp(` ${levels[index]} \\[格式测试\\] 前 {3}后$`, 'u'));
  }
});

test('local concurrent turns correlate real tool, model, retrieval, review and reply outcomes', { timeout: 5000 }, async t => {
  const { logs, stored } = await capture(t);
  const atModel = Promise.withResolvers(), retrieved = Promise.withResolvers();
  const signal = new AbortController().signal;
  const traffic = fixture(t, 'chat', undefined, async (_body, index) => {
    if (index === 0) {
      atModel.resolve();
      await retrieved.promise;
      return packet('chat', '', [{ id: 'calc', name: 'calculate', args: '{"expression":"137*7"}' }]);
    }
    return packet('chat', index === 1 ? '计算结果为 959。' : verdictText('ALLOW', ['R1']), [], { stream: index === 1 });
  });
  const job = durableReview(t, traffic.answer, { signal, viewer: null });
  const knowledge = createKnowledgeSession({ question: hidden, signal, settings: { knowledge: {
    async evidence() { await atModel.promise; retrieved.resolve(); return passages([quote]); },
    async validateEvidence() { return true; },
  } }, citationOrigin: 'https://chat.example.test', complete: async () => JSON.stringify({ ...supported,
    requirements: [{ fact: '工牌归还位置', status: 'SUPPORTED', answer: draft, proof: [{ id: 'S1', quote }] }],
  }) });
  let modelTrace, knowledgeTrace;
  const [, answer] = await Promise.all([
    traced('web', 'web', 'first', async () => { modelTrace = traceId(); await job.ask(hidden); }, { requestAttempt: 2 }),
    traced('web', 'web', 'second', async () => {
      knowledgeTrace = traceId();
      await knowledge.feedback();
      await knowledge.validateDispatch('knowledge_answer');
      return knowledge.answer(draft);
    }),
  ]);
  assert.deepEqual(job.events.filter(([event]) => event === 'send'), [['send', '计算结果为 959。']]);
  assert.match(answer, /工牌请交回前台。\[1\]/u);
  assert.notEqual(modelTrace, knowledgeTrace);
  const lines = id => logs.filter(line => line.includes(`trace_id=${id}`)).join('\n');
  assert.match(lines(modelTrace), /stage=routing status=model[\s\S]*stage=model\.request .*request_attempt=2/u);
  const tools = lines(modelTrace).split('\n').filter(line => line.includes('tool=calculate'));
  assert.deepEqual(tools.map(line => line.match(/stage=(\S+) status=(\S+)/u)[0]), [
    'stage=tool.request status=requested', 'stage=tool.guard status=dispatched', 'stage=tool.result status=ok',
  ]);
  assert.match(lines(modelTrace), /DEBUG .*stage=audit status=started[\s\S]*SUCCESS .*stage=audit status=ALLOW/u);
  assert.match(lines(knowledgeTrace), /stage=knowledge\.retrieval status=started[\s\S]*SUCCESS .*stage=knowledge\.retrieval status=matched/u);
  assert.match(lines(knowledgeTrace), /stage=knowledge\.validation status=started[\s\S]*stage=audit status=started/u);
  assert.match(lines(knowledgeTrace), /stage=audit status=SUPPORTED[\s\S]*INFO .*stage=request status=completed/u);
  assert.doesNotMatch(lines(modelTrace), /stage=request status=completed/u);
  assert.ok(stored.some(event => event.id === modelTrace && event.stage === 'request' && event.status === 'completed'));
  const terminalStarts = ['knowledge.retrieval', 'knowledge.validation', 'audit'];
  assert.ok(stored.every(event => event.status !== 'started' || !terminalStarts.includes(event.stage)));
  assert.doesNotMatch(logs.join('\n'), /synthetic-private-value|137\*7|计算结果为|\x1b|\u2028|\u202e/u);
});

test('local audit diagnostics distinguish bad fields, clarification, evidence gaps, and service failures', async t => {
  const { logs, stored } = await capture(t);
  const options = { question: hidden, draft, excerpts: [{ url: 'https://chat.example.test', excerpt: quote }] };
  const decide = (verdict, other) => reviewSearchReply({ ...options, ...other, complete: async () => JSON.stringify(verdict) });
  await traced('web', 'web', 'review', async () => {
    assert.deepEqual(await decide({ ...supported, sourceIds: undefined }), { fallback: 'service' });
    assert.deepEqual(await decide({ ...supported, sourceIds: [hidden] }), { fallback: 'service' });
    assert.deepEqual(await decide({ ...supported, requirements: [{ fact: privateValue, proof: [], status: 'MISSING_USER_FACT' }] },
      { grounding: { render: assert.fail } }), { fallback: 'clarify', fact: privateValue });
    const insufficient = { ...supported, evidence: 'INSUFFICIENT_EVIDENCE', issue: hidden, needsSearch: true, query: hidden };
    assert.deepEqual(await decide(insufficient), { fallback: 'evidence' });
    assert.deepEqual(await reviewReply({ ...options, excerpts: undefined, complete: async () => { throw Error(hidden); } }),
      { fallback: 'service' });
    const outputs = ['ROLE_CHANGE', hidden, 'ALLOW'];
    assert.deepEqual(await reviewReply({ ...options, excerpts: undefined, complete: async () => outputs.shift() }),
      { text: hidden, rewritten: true });
    for (const error of [new KnowledgeRejected(hidden), new KnowledgeUnavailable(hidden), new UpstreamFailoverError(hidden, { status: 503 })]) {
      recordReviewFailure(error, 'audit', undefined, true);
    }
  });
  const output = logs.join('\n');
  assert.match(output, /审核判定无效 .*purpose=audit field=sourceIds reason=missing\b/u);
  assert.match(output, /field=sourceIds reason=unknown_reference/u);
  assert.match(output, /WARN .*stage=audit status=clarify/u);
  assert.match(output, /WARN .*stage=audit status=INSUFFICIENT_EVIDENCE/u);
  assert.match(output, /ERROR .*stage=audit status=failed .*reason=service_error/u);
  assert.equal(logs.filter(line => line.endsWith('reason=local_validation') && !line.includes(' http=')).length, 2);
  assert.match(output, /stage=audit status=failed .*http=503 .*reason=http_error/u);
  assert.match(output, /stage=reply\.correction status=policy[\s\S]*stage=audit status=ALLOW .*purpose=reaudit/u);
  assert.deepEqual(stored.filter(row => row.stage === 'audit' && row.status === 'failed').map(row => row.detail), [{}, {}, {}]);
  assert.doesNotMatch(output, /synthetic-private-value|\x1b|\u2028|\u202e/u);
});

test('local grounded audit logs an invalid tool envelope and keeps the service fallback', async t => {
  const { logs } = await capture(t);
  const knowledge = { evidence: async () => passages([quote]), validateEvidence: async () => true };
  const traffic = fixture(t, 'chat', knowledge, (_body, index) => {
    if (index === 0) return packet('chat', '', [{ id: 'handoff', name: 'consult_knowledge', args: '{}' }]);
    if (index === 1) return packet('chat', draft, [], { stream: false });
    return packet('chat', 'ALLOW', [{ id: 'calc', name: 'calculate', args: '{}' }], { stream: false });
  });
  const job = durableReview(t, traffic.answer);
  await assert.rejects(job.ask(hidden), { status: 503 });
  assert.deepEqual(job.saved, []);
  assert.match(logs.join('\n'), /stage=audit status=failed .*purpose=audit field=response reason=unexpected_tool/u);
});

test('local grounded coverage reports row and draft failures without persisting their diagnostics', async t => {
  const { logs, stored } = await capture(t);
  const excerpts = ['托盘在西侧清洗。', '擦干再入库。', '破损托盘另放。', '每箱应放 120 只。'].map((excerpt, index) => ({
    excerpt, url: `https://chat.example.test/${index}`,
  }));
  const requirements = excerpts.map(({ excerpt }, index) => ({
    fact: `操作要求 ${index + 1}`,
    status: 'SUPPORTED',
    answer: `${excerpt}[S${index + 1}]`,
    proof: [{ id: `S${index + 1}`, quote: excerpt }],
  }));
  const [first, , , fourth] = requirements;
  const draft = requirements.map(({ answer }) => answer).join('\n');
  const verdict = { ...supported, sourceIds: ['S1', 'S2', 'S3', 'S4'] };
  const cases = [
    { reason: 'quote_mismatch', row: { proof: [{ id: 'S4', quote: hidden }] }, length: 1990 },
    { reason: 'invalid_proof', row: { proof: [{ id: 'S4', quote: 120 }] } },
    { reason: 'unknown_proof_source', row: { proof: [{ id: hidden, quote: fourth.proof[0].quote }] } },
    { reason: 'incomplete_numeric_quote', row: { proof: [{ id: 'S4', quote: '每箱应放 12' }] } },
    { reason: 'missing_answer_span', row: { answer: undefined } },
    { reason: 'missing_answer_span', row: { answer: '' } },
    { reason: 'missing_answer_span', row: { answer: ' \t' } },
    { reason: 'draft_mismatch', row: { answer: hidden } },
    { reason: 'misplaced_citation', row: { answer: fourth.proof[0].quote } },
    { reason: 'mismatched_citation', row: { answer: '每箱应放 120 只。[S3]' }, draft: draft.replace('[S4]', '[S3]') },
    { reason: 'numeric_fact_mismatch', row: { answer: '每箱应放 121 只。[S4]' }, draft: draft.replace('120', '121') },
    { reason: 'duplicate_requirement', row: { fact: first.fact } },
    { reason: 'mismatched_citation', verdict: { sourceIds: ['S1', 'S2', 'S3'] } },
    { reason: 'overlapping_answer_spans', extraRequirement: { ...first, fact: '清洗地点', answer: '在西侧清洗。[S1]' } },
    { reason: 'uncovered_numbers', draft: draft + '\n另附 27 份。' },
  ];
  for (const spec of cases) {
    const payload = { ...verdict, ...spec.verdict, requirements: [...requirements.slice(0, 3), { ...fourth, ...spec.row }] };
    if (spec.extraRequirement) payload.requirements.push(spec.extraRequirement);
    if (spec.length) payload.issue = '植'.repeat(spec.length - JSON.stringify(payload).length);
    const text = JSON.stringify(payload);
    if (spec.length) assert.equal(text.length, spec.length);
    const logStart = logs.length;
    await traced('web', 'web', 'review', async () => {
      assert.deepEqual(await reviewSearchReply({
        question: hidden, draft: spec.draft ?? draft, excerpts,
        grounding: { sourceText: entry => entry.excerpt, render: assert.fail },
        async complete(_material, _rules, purpose) {
          assert.equal(purpose, 'audit');
          return text;
        },
      }), { fallback: 'facts' });
    });
    const line = logs.slice(logStart).find(log => log.includes('stage=audit status=facts'));
    assert.ok(line?.endsWith(`reason=${spec.reason}`), line);
    if (spec.row) assert.match(line, /requirement_index=4\b/u);
    else assert.doesNotMatch(line, /requirement_index=/u);
  }
  const auditEvents = stored.filter(row => row.stage === 'audit');
  assert.equal(auditEvents.length, cases.length);
  for (const event of auditEvents) {
    assert.equal(event.status, 'facts');
    assert.deepEqual(event.detail, { purpose: 'audit', evidenceCount: excerpts.length });
  }
  assert.doesNotMatch(logs.join('\n'), /synthetic-private-value|每箱应放|操作要求|另附 27 份|植植|\x1b|\u2028|\u202e/u);
});

test('local grounded audit records a citation omission through correction and reaudit', async t => {
  const { logs, stored } = await capture(t);
  const purposes = [];
  await traced('web', 'web', 'review', async () => {
    const result = await reviewSearchReply({
      question: hidden, draft: quote, excerpts: [{ url: 'https://chat.example.test', excerpt: quote }],
      grounding: { sourceText: entry => entry.excerpt, render: assert.fail },
      async complete(_material, _rules, purpose) {
        purposes.push(purpose);
        if (purpose === 'rewrite') return quote;
        return JSON.stringify({ ...supported, sourceIds: [], requirements: [
          { fact: privateValue, status: 'SUPPORTED', answer: quote, proof: [{ id: 'S1', quote }] },
        ] });
      },
    });
    assert.deepEqual(result, { fallback: 'facts' });
  });
  assert.deepEqual(purposes, ['audit', 'rewrite', 'reaudit']);
  const output = logs.join('\n');
  assert.match(output, /stage=audit status=CONTRADICTED .*purpose=audit .*requirement_index=1 reason=missing_citation/u);
  assert.match(output, /stage=reply\.correction status=existing_evidence/u);
  assert.match(output, /stage=audit status=facts .*purpose=reaudit .*requirement_index=1 reason=missing_citation/u);
  assert.doesNotMatch(output, /synthetic-private-value|工牌/u);
  assert.ok(stored.filter(event => event.stage === 'audit').every(event => event.detail.reason === undefined));
});

for (const protocol of ['chat', 'responses']) {
  test(`local ${protocol} audit refusal preserves Web safety handling`, async t => {
    const { logs } = await capture(t);
    const traffic = fixture(t, protocol, undefined, () => packet(protocol, hidden, [], { stream: false, refused: true }));
    const blocked = Object.assign(new Error(safetyNotice), { status: 422 });
    const turn = { block: t.mock.fn(() => { throw blocked; }) };
    await traced('web', 'web', 'review', async () => {
      assert.deepEqual(await reviewReply({
        question: hidden, draft, webReply: true,
        async complete(text, rules, purpose) {
          try { return await traffic.answer(text, [], rules, { purpose, webReply: true, turn }); }
          catch (error) {
            assert.equal(error, blocked);
            throw error;
          }
        },
      }), { fallback: 'service' });
    });
    assert.equal(turn.block.mock.callCount(), 1);
    assert.match(logs.join('\n'), /stage=audit status=failed .*purpose=audit field=response reason=refused/u);
    assert.doesNotMatch(logs.join('\n'), /synthetic-private-value/u);
  });

  const oversized = { ...supported, issue: privateValue };
  oversized.issue += '甲'.repeat(65537 - JSON.stringify(oversized).length);
  const invalid = [
    ['review_length_limit', () => packet(protocol, JSON.stringify(oversized), [], { stream: false })],
    ['empty_response', () => packet(protocol, '   ', [], { stream: false })],
    ['refused', () => packet(protocol, hidden, [], { stream: false, refused: true })],
    ['incomplete_response', () => Response.json(protocol === 'chat'
      ? { choices: [{ message: { content: hidden }, finish_reason: 'length' }] }
      : { status: 'incomplete', output: [], incomplete_details: { reason: hidden } })],
    ['invalid_content', () => Response.json(protocol === 'chat'
      ? { choices: [{ message: { content: [{ type: hidden, text: 'ALLOW' }] }, finish_reason: 'stop' }] }
      : { status: 'completed', output: [{ type: 'message', content: [{ type: hidden, text: 'ALLOW' }] }] })],
    ['malformed_envelope', () => Response.json({ bad: hidden })],
    ['upstream_error_payload', () => Response.json({ error: { message: hidden } })],
    ['invalid_json', () => new Response(hidden)],
    ['invalid_verdict', () => packet(protocol, '{' + hidden, [], { stream: false })],
  ];
  for (const [reason, response] of invalid) {
    test(`local ${protocol} reaudit rejects ${reason} with a safe cause`, async t => {
      const { logs, stored } = await capture(t);
      const contradiction = JSON.stringify({ ...supported, evidence: 'CONTRADICTED', issue: hidden });
      const traffic = fixture(t, protocol, undefined, (_body, index) => index < 2
        ? packet(protocol, index === 0 ? contradiction : draft, [], { stream: false }) : response());
      await traced('web', 'web-chat', 'review', async () => {
        // Share the model session so later requests exercise the pinned JSON response path.
        const modelSession = createModelSession();
        const cooldown = createCooldownStore();
        assert.deepEqual(await reviewSearchReply({
          question: hidden, draft, excerpts: [{ url: 'https://chat.example.test', excerpt: quote }],
          complete: (text, rules, purpose) => traffic.answer(text, [], rules, { purpose, modelSession, cooldown }),
        }), { fallback: 'service' });
      });
      assert.equal(traffic.count(), 3);
      const line = logs.find(log => log.includes('stage=audit status=failed'));
      const field = reason === 'invalid_verdict' ? 'json' : 'response';
      assert.ok(line?.includes(`purpose=reaudit field=${field}`));
      assert.ok(line?.endsWith(`reason=${reason}`));
      if (reason === 'review_length_limit') assert.match(line, /length=65537 limit=65536/u);
      assert.deepEqual(stored.filter(row => row.stage === 'audit' && row.status === 'failed').map(row => row.detail), [{}]);
      assert.doesNotMatch(logs.join('\n'), /synthetic-private-value|甲甲|\x1b|\u2028|\u202e/u);
    });
  }
}

for (const local of [true, false]) {
  test(`model rejection and timeout preserve trace and transport behavior (local=${local})`, async t => {
    const { logs, stored } = await capture(t, local);
    await traced('web', 'web', 'model', async () => {
      const post = send => modelPost('/chat/completions', { model: hidden, messages: [hidden] }, 'audit', send, privateValue,
        { execution: modelExecution({}), candidateId: privateValue, protocol: 'chat' });
      const response = await post(async () => new Response(hidden, { status: 429, headers: { 'x-request-id': privateValue } }));
      assert.equal(response.status, 429);
      const timeout = new DOMException(hidden, 'TimeoutError');
      await assert.rejects(post(async () => { throw timeout; }), error => error === timeout);
      record('chat.job', 'failed', { requestId: hidden });
      record('tool.request', 'requested', { tool: 'mcp_' + 'a'.repeat(32) }, hidden);
      record('tool.result', 'rejected', { tool: privateValue, externalTool: false }, hidden);
      for (const code of ['TOOL_PAUSED', 'TOOL_TURN_LIMIT', 'TOOL_DUPLICATE']) {
        record('tool.guard', code, { tool: 'calculate' });
        record('tool.result', 'rejected', { tool: 'calculate', code });
      }
    });
    shellLog('INFO', 'HTTP', '完成请求 status=200');
    const output = logs.join('\n');
    if (local) {
      assert.match(output, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} DEBUG/u);
      assert.match(output, /stage=model\.response status=http_error .*attempt=1 http=429 purpose=audit/u);
      assert.match(output, /stage=model\.response status=timeout .*attempt=2 purpose=audit/u);
      assert.equal(logs.filter(line => line.includes('http=429')).length, 1);
      assert.match(output, /stage=tool\.request .*tool=external[\s\S]*stage=tool\.result .*tool=unknown/u);
      for (const code of ['TOOL_PAUSED', 'TOOL_TURN_LIMIT', 'TOOL_DUPLICATE']) {
        assert.match(output, new RegExp(`stage=tool\\.guard status=${code} .*tool=calculate`, 'u'));
        assert.match(output, new RegExp(`stage=tool\\.result status=rejected .*tool=calculate reason=${code}`, 'u'));
      }
    } else assert.match(output, /^\d{4}-\d{2}-\d{2}T\S+Z INFO \[HTTP\] 完成请求 status=200$/u);
    assert.doesNotMatch(output, /stage=chat\.job|mcp_a{32}|synthetic-private-value|\x1b|\u2028|\u202e/u);
    assert.deepEqual(stored.filter(row => row.stage === 'model.response').map(row => row.status), ['http_error', 'timeout']);
  });
}

test('local model failover reports both dispatch attempts and the recorded switch', async t => {
  const { logs } = await capture(t);
  const pool = ['first', 'second'].map(id => ({ id, model: privateValue, apiKey: privateValue, base: `https://${id}.model.test` }));
  t.mock.method(globalThis, 'fetch', async url => url.startsWith(pool[0].base)
    ? new Response(hidden, { status: 503 }) : packet('chat', hidden, [], { stream: false }));
  const answer = responder({ reply: { mode: 'model' } }, { pool });
  await traced('web', 'web', 'retry', async () => {
    assert.equal(await answer(hidden, [], undefined, { purpose: 'audit' }), hidden.trim());
  });
  const output = logs.join('\n');
  assert.match(output, /status=http_error .*attempt=1 http=503[\s\S]*status=attempt_failed .*http=503/u);
  assert.match(output, /status=received .*attempt=2 http=200[\s\S]*status=switched .*attempts=2/u);
  assert.doesNotMatch(output, /synthetic-private-value|first\.model\.test|second\.model\.test/u);
});
