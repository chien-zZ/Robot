import assert from 'node:assert/strict';
import test from 'node:test';
import { mcpData, failedPublicRead } from '../mcp-catalog.mjs';
import { modelBudget } from '../model-budget.mjs';
import { reviewReply } from '../reply-review.mjs';
import { reviewSession } from '../review-session.mjs';
import { toolSuccess } from '../tool-result.mjs';
import { publicLink, receiptSources } from '../web-answer-material.mjs';
import { completionReview } from '../web-completion.mjs';
import { completionLedger } from '../web-completion-proof.mjs';
import { unsupportedLinks } from '../web-references.mjs';
import { durableReview, fixture, packet, publicRecords } from './knowledge-handoff-fixture.mjs';
import { verdictText } from './review-packets.mjs';

const url = 'https://records.example.org/item';
const text = '本周闭馆。';
const tool = 'folio';
const question = '核对开馆日期，核对地点';
const data = value => toolSuccess(tool, { source: 'untrusted_external_data', value });

function options(value, enabled = true) {
  const independentReview = reviewSession({ platform: 'web', sender: 'reader', id: 'request' }, 'window', modelBudget(),
    { deliveryReviewEnabled: enabled });
  const callId = independentReview.bindMcp(tool, {}, undefined, true);
  const mcpEvidence = [{ tool, callId, publicRead: true, result: data(value) }];
  const complete = enabled ? () => verdictText('ALLOW', ['S1']) : assert.fail;
  return { independentReview, mcpEvidence, webReply: true, question, complete };
}

test('static public targets follow the page reader domain rules', () => {
  for (const host of ['office.lan', 'router.home.arpa', 'office.LAN.', 'archive.test', 'hidden.onion', 'internal.invalid']) {
    assert.equal(publicLink('https://' + host + '/page'), false, host);
  }
  assert.equal(publicLink(url), true);
});

test('job errors are business data and lookup errors are failed receipts', () => {
  const job = { job: 'alpha', status: 'failed', error: { code: 17 } };
  assert.equal(failedPublicRead(job), false);
  assert.equal(failedPublicRead({ status: 'failed', error: job.error, results: [{ url, text }] }), true);
  assert.equal(failedPublicRead({ error: job.error }), true);
});

test('multiple text blocks parse structured records and exclude failed or incomplete JSON', () => {
  const records = [
    JSON.stringify({ status: 'failed', results: [{ url: url + '/bad', text }] }),
    '{"url":"' + url + '/fragment","snippet":"debris"',
    JSON.stringify({ url: url + '/empty' }),
    JSON.stringify({ url, text }),
  ];
  const content = records.map(text => ({ type: 'text', text }));
  const value = mcpData({ content }, '', 4096).value;
  assert.deepEqual(receiptSources(options(value).mcpEvidence).map(row => [row.url, row.excerpt]), [[url, text]]);
});

test('numeric link labels need a matching source, even for URLs in the question', () => {
  const supplied = { question: url };
  for (const draft of ['[99](' + url + ')', '[**99**](' + url + ')', '[９９][a]\n\n[a]: ' + url]) {
    assert.equal(unsupportedLinks(draft, supplied), true, draft);
  }
  assert.equal(unsupportedLinks('[原文](' + url + ')', supplied), false);
  assert.equal(unsupportedLinks('[1](' + url + ')', { sources: [url] }), false);
  assert.equal(unsupportedLinks('[1] First\n\n[2] Second', {}), false);
});

test('a rewritten partial answer cannot reuse the original checklist approval', async () => {
  const opt = options({ url, text });
  const draft = text + '[1]';
  const rewrite = '额外声明。[S1]';
  const verified = [];
  opt.independentReview.checklist = {
    material: () => ({ inventory: [] }),
    checked: body => body === draft,
    verify(body) {
      verified.push(body);
      return false;
    },
  };
  const checked = await reviewReply({ ...opt, draft, complete(raw, rules, purpose) {
    if (purpose === 'rewrite') return rewrite;
    return verdictText(purpose === 'audit' ? 'ROLE_CHANGE' : 'ALLOW', ['S1']);
  } });
  assert.deepEqual(verified, [rewrite]);
  assert.equal(checked.text, undefined);
});

for (const enabled of [true, false]) {
  test('filtered sources keep their original positions, review=' + enabled, async () => {
    const results = [{ url: url + '?private=1', text: '旧记录' }, { url, text }];
    const value = mcpData({ structuredContent: { results } }, '', 4096).value;
    const answer = draft => reviewReply({ ...options(value, enabled), draft });
    assert.equal((await answer('旧记录[1]')).text, undefined);
    for (const draft of [text + '[2]', text + '[1](' + url + ')', text + '[1]\n\n来源\n[1] ' + url]) {
      assert.equal((await answer(draft)).text, text + '[1]\n\n搜索来源\n[1] ' + url);
    }
    const list = '[1] First\n\n[2] Second';
    const listAnswer = await answer(list);
    assert.equal(listAnswer.text?.split('\n\n搜索来源')[0], list);
  });

  test('source references enforce receipt measurements, review=' + enabled, async () => {
    const value = { url, text: '重 12 kg。', amount: 12, unit: 'kg' };
    const answer = draft => reviewReply({ ...options(value, enabled), draft });
    assert.equal((await answer('重 99 kg。[S1]')).text, undefined);
    assert.equal((await answer('重 12 g。[S1]')).text, undefined);
    if (enabled) assert.equal((await answer('重 99 kg。')).text, undefined);
    assert.equal((await answer('重 12 kg。[S1]')).text, '重 12 kg。[1]\n\n搜索来源\n[1] ' + url);
  });

  test('server reminder URLs survive review=' + enabled, async t => {
    const call = { id: 'list', name: 'list_reminders', args: '{}' };
    const reminders = [{ code: 'R-1', text: '检查 ' + url, dueAt: '2030-01-01T08:00:00+08:00', status: 'pending' }];
    const reminderSession = { run: async () => toolSuccess(call.name, { reminders }) };
    const model = fixture(t, 'chat', undefined, (body, i) => {
      if (!i) return packet('chat', '', [call]);
      assert.ok(JSON.parse(body.messages.at(-1).content).draft.includes(url));
      return packet('chat', verdictText(), [], { stream: false });
    });
    const run = (input, history, rules, opt) => model.answer(input, history, rules, { ...opt, reminderSession });
    const job = durableReview(t, run, { settings: { mode: 'model', deliveryReviewEnabled: enabled } });
    await job.ask('查看我的提醒');
    assert.ok(job.saved[0][1].includes('检查 ' + url));
    assert.equal(model.count(), enabled ? 2 : 1);
    const forged = await reviewReply({ ...options({}, enabled), mcpEvidence: [], reminderReply: job.saved[0][1],
      draft: job.saved[0][1] + ' https://invented.example.org', complete: enabled ? () => verdictText() : assert.fail });
    assert.ok(!forged.text?.includes('invented'));
  });

  test('marker normalization preserves the checked partial report, review=' + enabled, async t => {
    const value = { url, text };
    const opt = options(value, enabled);
    const ledger = completionLedger(question);
    const [offer] = publicRecords({ structuredContent: value }, tool).mcp().offers;
    ledger.add(offer, {}, data(value));
    const inventory = question.split('，').map((span, i) => ({ span, criterion: span, tool: i ? '' : tool, dependsOn: [] }));
    inventory[0].resultPath = ['text'];
    const review = completionReview({}, { offered: new Map([[tool, offer]]) }, { ...opt, signal: t.signal }, { goal: question, ledger, inventory });
    const quote = text + '[1]';
    const items = [
      { ...inventory[0], status: 'verified', quote, proof: ledger.rows[0].id, args: {}, path: ['text'] },
      { ...inventory[1], status: 'blocked' },
    ];
    const draft = await review.recover(quote, { policy: 'pass', items });
    assert.ok(draft.startsWith(quote));
    assert.equal(review.checked(draft), true);
    const checked = await reviewReply({ ...opt, draft });
    assert.equal(checked.text, draft + '\n\n搜索来源\n[1] ' + url);
    assert.equal(review.checked(draft + '改写'), false);
    opt.independentReview.seal(checked.text);
    assert.throws(() => opt.independentReview.verify(checked.text + '改写'), { status: 409 });
  });
}
