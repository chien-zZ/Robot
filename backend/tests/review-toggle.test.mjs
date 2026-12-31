import assert from 'node:assert/strict';
import test from 'node:test';
import { installTracing } from '../agent-trace.mjs';
import { matchesReview, reviewDraft } from '../audit-tasks.mjs';
import { runCalculation } from '../calculator.mjs';
import { createKnowledgeSession, KnowledgeRejected } from '../knowledge-answer.mjs';
import { modelBudget } from '../model-budget.mjs';
import { reviewReply } from '../reply-review.mjs';
import { judgeDelivery } from '../review-delivery.mjs';
import { reviewSession } from '../review-session.mjs';
import { traceExecution } from '../trace-execution.mjs';
import { webCalendar } from '../web-calendar.mjs';
import { completionReview } from '../web-completion.mjs';
import { requireTaskExecutionIntent } from '../web-task-decision.mjs';
import { durableReview, fixture, packet, passages, publicRecords, reply } from './knowledge-handoff-fixture.mjs';

const settings = { ...reply, deliveryReviewEnabled: false };
const signal = new AbortController().signal;
const question = '请回答问题。';
const draft = '**原样答复**';
const session = () => reviewSession({ platform: 'web', sender: 'reader', id: 'request' }, 'window', modelBudget(), settings);
const options = () => ({ independentReview: session(), signal, question, complete: assert.fail });

const notice = 'https://public.example.org/opening';
const closed = '展厅周一闭馆。';
const records = [{ url: 'https://archive.example.org/', text: '去年开放。' }, { url: notice, text: closed }];

for (const protocol of ['chat', 'responses']) {
  for (const [label, body, expected, personal] of [
    ['public', closed + '[公告](' + notice + ')', closed + '公告[1]\n\n搜索来源\n[1] ' + notice],
    ['unrelated', closed, closed],
    ['unbound', closed + '[3]'],
    ['conflict', closed + '[S1](' + notice + ')'],
    ['forged', closed + '[2] https://invented.example.org/'],
    ['fragment', closed + ' ' + notice + '#secret'],
    ['personal', closed + ' ' + notice, undefined, true],
    ['private record', closed, closed, true],
  ]) {
    test(protocol + ' review off checks public citation scope before saving ' + label, async t => {
      const { call, mcp } = publicRecords({ structuredContent: { records } }, 'record_reader');
      const turn = mcp();
      turn.offers[0].personal = Boolean(personal);
      const model = fixture(t, protocol, undefined, (request, index) => {
        assert.ok(index < 2);
        return packet(protocol, index ? body : '', index ? [] : [call], { stream: Boolean(request.stream) });
      });
      const job = durableReview(t, model.answer, { settings, mcp: () => turn });
      const run = job.ask('请核实开馆时间。');
      if (expected) await run;
      else await assert.rejects(run, { status: 422 });
      assert.deepEqual(job.saved.map(row => row[1]), expected ? [expected] : []);
      assert.deepEqual(job.events.filter(([type]) => type !== 'step'), expected ? [['send', expected]] : []);
      assert.equal(model.count(), 2);
      assert.equal(job.modelTurn.budget.taskUsage().reviewed, 0);
    });
  }
}

function publicOptions() {
  const opt = options();
  const tool = 'folio';
  const callId = opt.independentReview.bindMcp(tool, {}, undefined, true);
  const result = { tool, ok: true, data: { source: 'untrusted_external_data', value: { records } } };
  return { ...opt, webReply: true, mcpEvidence: [{ callId, tool, result, publicRead: true }] };
}

test('only citation tokens change in a reply with code, a list and a user link', async () => {
  const link = 'https://example.org/original?item=7';
  const examples = ['[1] 甲', '[2] 乙', '`a[1] = "[S9]"`', '~~~js', 'let item = arr[2]', '~~~', '[你的链接](' + link + ')'].join('\n');
  const opt = publicOptions();
  const body = examples + '\n' + closed;
  const checked = await reviewReply({ ...opt, question: '保留 ' + link, draft: body + '［２］' });
  assert.equal(checked.text, body + '[1]\n\n搜索来源\n[1] ' + notice);
  opt.independentReview.seal(checked.text);
  opt.mcpEvidence[0].result.data.value = {};
  assert.throws(() => opt.independentReview.verify(checked.text), { status: 409 });
});

test('review off cannot join a different tool or unbound call to the current receipt', async () => {
  for (const mismatch of [{ callId: 'M2' }, { tool: 'other' }, { publicRead: false }]) {
    const opt = publicOptions();
    Object.assign(opt.mcpEvidence[0], mismatch);
    const checked = await reviewReply({ ...opt, draft: closed + '[2]' });
    assert.equal(checked.text, undefined);
  }
});

for (const protocol of ['chat', 'responses']) {
  test(protocol + ' review off preserves a successful explicit page redirect and its query', async t => {
    const url = 'https://example.org/notice';
    const finalUrl = 'https://example.org/actual?doc=7';
    const readUrl = t.mock.fn(async () => ({ tool: 'read_url', ok: true, data: { url: finalUrl, text: closed }, error: null }));
    const call = { name: 'read_url', id: 'page', args: JSON.stringify({ url }) };
    const model = fixture(t, protocol, undefined, (body, index) =>
      packet(protocol, index ? closed : '', index ? [] : [call], { stream: Boolean(body.stream) }));
    const answer = (text, history, rules, options) => model.answer(text, history, rules, { ...options, readUrl });
    const job = durableReview(t, answer, { settings });
    await job.ask('请读这份公告 ' + url);
    assert.equal(readUrl.mock.callCount(), 1);
    assert.equal(job.saved[0][1], closed + '\n\n网页来源\n[1] ' + finalUrl);
    assert.equal(model.count(), 2);
  });
}

for (const protocol of ['chat', 'responses']) {
  test(protocol + ' skips delivery only, saves exact text and records no reviewer attempt', async t => {
    const events = [];
    t.after(await installTracing(() => ({
      async start() {}, async end() {},
      async begin() { return { id: 'trace', secrets: new Set(), pending: Promise.resolve() }; },
      write(_trace, stage, status, detail) { return () => events.push({ stage, status, detail }); },
    })));
    const model = fixture(t, protocol, undefined, body => packet(protocol, draft, [], { stream: Boolean(body.stream) }));
    const job = durableReview(t, model.answer, { settings });
    await job.ask(question);
    assert.equal(model.count(), 1);
    assert.deepEqual(job.events, [['send', draft]]);
    assert.deepEqual(job.saved, [[question, draft, 'request']]);
    const results = events.filter(row => row.stage === 'review.result');
    assert.equal(results.length, 1);
    const [{ status, detail }] = results;
    assert.deepEqual([status, detail.reason, detail.mode, detail.phase, detail.attempt, detail.ms],
      ['skipped', 'off', 'off', 'delivery', null, null]);
    const checks = events.filter(row => row.stage === 'review.check');
    assert.deepEqual(checks.map(row => row.detail.reason), ['off', 'off', 'not_applicable', 'off', 'off']);
    assert.equal(events.some(row => row.stage === 'audit'), false);
    assert.deepEqual(traceExecution(events, true).review, { audit: { skipped: 1 } });
  });

  test(protocol + ' checks a real calculator result and never sends it to a reviewer', async t => {
    const call = { name: 'calculate', id: 'compute', args: JSON.stringify({ expression: '17*19' }) };
    const model = fixture(t, protocol, undefined, (body, i) =>
      packet(protocol, i ? '答案是 323。' : '', i ? [] : [call], { stream: Boolean(body.stream) }));
    const job = durableReview(t, model.answer, { settings });
    await job.ask('计算 17*19');
    assert.equal(model.count(), 2);
    assert.deepEqual(job.saved, [['计算 17*19', '答案是 323。', 'request']]);
    assert.equal(job.modelTurn.budget.taskUsage().reviewed, 0);
  });
}

test('isolated skips, copies, other sessions, edited drafts, modified inputs and cancellation cannot authorize delivery', async () => {
  const controller = new AbortController();
  const opt = { ...options(), signal: controller.signal };
  const { result, input } = await judgeDelivery(opt, draft, [], {}, 0);
  assert.equal(matchesReview(result, input), false);
  const other = session();
  for (const value of [result, structuredClone(result), await reviewDraft(input, { mode: 'off' })]) {
    other.onResult(value, input);
    assert.throws(() => other.seal(draft), { status: 409 });
  }
  const current = opt.independentReview;
  assert.throws(() => current.seal(draft + '!'), { status: 409 });
  current.seal(draft);
  current.verify(draft);
  assert.throws(() => current.verify(draft + '!'), { status: 409 });
  input.attempt++;
  assert.throws(() => current.verify(draft), { status: 409 });
  input.attempt--;
  controller.abort();
  assert.throws(() => current.verify(draft), { status: 409 });
});

test('only trusted search links render and calculation mismatches remain blocked', async () => {
  const url = 'https://example.org/page';
  const opt = { ...options(), excerpts: [{ url, excerpt: '周一闭馆' }] };
  const { text } = await reviewReply({ ...opt, draft: '周一闭馆。[S1]' });
  assert.equal(text, '周一闭馆。[1]\n\n搜索来源\n[1] ' + url);
  opt.independentReview.seal(text);
  assert.throws(() => opt.independentReview.verify(text + '。'));
  for (const bad of ['周一闭馆。[S2]', '周一闭馆。[S1] https://other.test']) {
    assert.equal((await reviewReply({ ...opt, draft: bad })).text, undefined);
  }
  const localEvidence = [runCalculation('calculate', { expression: '17*19' })];
  assert.equal((await reviewReply({ ...options(), localEvidence, draft: '答案是 324。' })).text, undefined);
});

test('a final result can replace an intermediate calculation without hiding forged or misquoted receipts', async () => {
  const localEvidence = ['17*19', '323+10'].map(expression => runCalculation('calculate', { expression }));
  const check = (draft, results = localEvidence) => reviewReply({ ...options(), draft, localEvidence: results });
  const opt = options();
  const { input } = await judgeDelivery({ ...opt, localEvidence }, '合计 333。', [], {}, 0);
  assert.equal((await reviewDraft(input, { mode: 'off' })).reason, 'invalid_receipt');
  assert.equal((await check('合计 333。')).text, '合计 333。');
  for (const draft of ['合计 323。', '先算出 323，合计 334。', '合计 1333。', '合计 333。[R1]']) {
    assert.equal((await check(draft)).fallback, 'facts', draft);
  }
  const forged = structuredClone(localEvidence);
  forged[0].data.result = 324;
  assert.equal((await check('合计 333。', forged)).fallback, 'facts');
});

test('uncited search excerpts cannot supply a footer or veto a draft on an unrelated date', async () => {
  const calendar = webCalendar('明天', Date.parse('2031-01-03T03:00:00Z'));
  const stale = { url: 'https://example.org/old', excerpt: '2030-01-04 休息。' };
  const fresh = { url: 'https://example.org/new', excerpt: '2031-01-04 开放。' };
  const opt = { ...options(), calendar };
  const draft = '暂时无法核实开放时间。';
  for (const excerpts of [[stale], [fresh, stale]]) {
    const { text } = await reviewReply({ ...opt, excerpts, draft });
    assert.equal(text, draft);
    opt.independentReview.seal(text);
    opt.independentReview.verify(text);
  }
  const excerpts = [stale, fresh];
  assert.equal((await reviewReply({ ...opt, excerpts, draft: '休息。[S1]' })).fallback, 'date');
  assert.equal((await reviewReply({ ...opt, excerpts, draft: '开放。[S2]' })).text, '开放。[1]\n\n搜索来源\n[1] ' + fresh.url);
});

test('skipped knowledge review accepts a scoped numeric paraphrase with exact measurements', async () => {
  const quote = '每次可借12本书。';
  const draft = '单次借阅上限为12本书。[S1]';
  const answer = (text, source = quote) => {
    const knowledge = { evidence: async () => passages([source]), validateEvidence: async () => true };
    return createKnowledgeSession({ ...options(), settings: { knowledge } }).answer(text);
  };
  assert.ok((await answer(draft)).startsWith(draft.replace('S1', '1')));
  assert.ok((await answer(draft, '借阅规则。\n' + quote)).startsWith(draft.replace('S1', '1')));
  const cap = '甲站每人补贴上限为50元。[S1]';
  const policy = '甲站每人最多补贴50元。';
  assert.ok((await answer(cap, policy)).startsWith(cap.replace('S1', '1')));
  for (const altered of [cap.replace('甲站', '乙站'), cap.replace('上限', '下限'), cap.replace('每人', '每天')]) {
    await assert.rejects(answer(altered, policy), KnowledgeRejected);
  }
  for (const value of ['2本书', '12.0本书', '12箱书', '-12本书', '12本书。还可免登记']) {
    await assert.rejects(answer(draft.replace('12本书', value)), KnowledgeRejected);
  }
  await assert.rejects(answer(draft.replace('借阅', '借出')), KnowledgeRejected);
  for (const source of ['# 仅限会员\n' + quote, '试用期内，' + quote, '每次不可借12本书。', '每月可借12本书。']) {
    await assert.rejects(answer(draft, source), KnowledgeRejected);
  }
});

test('explicit knowledge saves and delivers the same rendered sources with one generation', async t => {
  const knowledge = { evidence: async () => passages(['展厅周一闭馆。']), validateEvidence: async () => true };
  const model = fixture(t, 'chat', knowledge, body => packet('chat', '展厅周一闭馆。[S1]', [], { stream: Boolean(body.stream) }));
  const job = durableReview(t, model.answer, { settings });
  await job.ask('/kb 展厅周一开门吗？');
  assert.equal(model.count(), 1);
  const text = job.events.find(([kind]) => kind === 'send')[1];
  assert.ok(text.startsWith('展厅周一闭馆。[1]\n\n资料来源\n'));
  assert.equal(job.saved[0][1], text);
});

test('knowledge handoff binds citations, calculation lines, operands and live read permission', async () => {
  const args = { expression: '3*8' };
  const calculations = [{ id: 'C1', args, result: runCalculation('calculate', args).data }];
  const source = '每组发8枚标签。';
  const fact = source + '[S1]';
  const valid = fact + '\n3*8 = 24 [C1]';
  for (const [body, allowed = true, count = 3] of [[valid], [valid, false], [valid, true, 4], [valid.replace('8枚', '9枚')], [valid.replace('3*8', '2*12')],
    [valid.replace('S1', 'S2')], [valid.replace(' [C1]', '')], [valid.replace('24', '25')], [valid.replace(fact, '无引用')]]) {
    const opt = options();
    const knowledge = { evidence: async () => passages([source]), validateEvidence: async () => allowed };
    const client = createKnowledgeSession({ ...opt, question: '有' + count + '组，共发多少枚？', settings: { knowledge } });
    const answer = client.answer(body, { calculations });
    if (!allowed || count !== 3 || body !== valid) await assert.rejects(answer, KnowledgeRejected);
    else {
      const text = await answer;
      assert.ok(text.startsWith(source + '[1]\n`3*8 = 24`\n\n资料来源\n'));
      opt.independentReview.verify(text);
    }
  }
});

test('generation still denies unauthorized intent and an unverified checklist', async () => {
  const calls = [];
  const opt = { ...options(), workSignal: signal };
  const offer = { effect: 'read', definition: { name: 'lookup', parameters: {} } };
  const state = { candidate: {}, protocol: 'chat', offered: new Map([['lookup', offer]]) };
  const client = { postPinned(candidate, path, body, purpose) {
    calls.push(purpose);
    const text = purpose === 'task_intent' ? 'DENY' : '{"policy":"veto"}';
    return { response: { ok: true }, parsed: { protocol: 'chat', finishReason: 'stop', toolCalls: [], text } };
  } };
  const plan = { authorization: [], steps: [{ id: 'read', capability: 'lookup' }] };
  await assert.rejects(requireTaskExecutionIntent(client, state, question, opt, plan), { status: 422 });
  const inventory = [{ span: question, tool: '', criterion: '回答问题', dependsOn: [] }];
  opt.independentReview.checklist = completionReview(client, state, opt, { goal: question, inventory, ledger: { rows: [] } });
  await assert.rejects(reviewReply({ ...opt, draft }), { status: 422 });
  assert.deepEqual(calls, ['task_intent', 'completion_check']);
});
