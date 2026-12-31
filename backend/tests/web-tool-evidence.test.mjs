import assert from 'node:assert/strict';
import test from 'node:test';
import { createModelTurn } from '../reply.mjs';
import { reviewReply } from '../reply-review.mjs';
import { mcpData } from '../mcp-catalog.mjs';
import { toolFailure, toolSuccess } from '../tool-result.mjs';
import { reviewSession } from '../review-session.mjs';
import { receiptSources } from '../web-answer-material.mjs';
import { unsupportedLinks } from '../web-references.mjs';
import { durableReview, fixture, packet, publicRecords } from './knowledge-handoff-fixture.mjs';
import { verdictText } from './review-packets.mjs';

const source = 'https://public.example.org/notice';
const fact = '周一闭馆。';

test('source records require a successful matching read, one public URL and its own excerpt', () => {
  const callId = 'M1';
  const tool = 'folio';
  const entry = { url: source, snippet: fact };
  const observation = value => ({ tool, callId, publicRead: true, result: toolSuccess(tool, { source: 'untrusted_external_data', value }) });
  const sanitized = mcpData({ structuredContent: { url: 'https://private:token@example.org', text: fact } }, '', 1024);
  assert.deepEqual(receiptSources([observation(sanitized.value)]), []);
  const valid = observation({ items: [entry, entry] });
  assert.deepEqual(receiptSources([valid]), [{ url: source, excerpt: fact, title: '', callId, tool }]);
  assert.deepEqual(receiptSources([valid, valid]), []);
  assert.deepEqual(receiptSources([{ ...valid, result: { ...valid.result, ok: false } }]), []);
  assert.deepEqual(receiptSources([{ ...valid, publicRead: false }, { ...valid, tool: 'other' }, { ...valid, callId: undefined }]), []);
  for (const data of [
    { items: [entry, { url: source, text: '另一段原文' }] }, { ...entry, url: source + '#section' },
    { ...entry, url: 'http://office.internal/record' }, { ...entry, url: source + '.' },
    { items: [{ url: source }, { text: fact }] }, { url: source, title: '标题' }, { url: source, text: ' ' },
    { url: source, href: 'https://different.example.org', text: fact }, { error: 'invalid', items: [entry] },
    { ...entry, ok: false }, { ...entry, status: 'failed' }, 'URL: ' + source, source + ' https://other.example.org ' + fact,
    ...['file:///tmp/no', 'https://private:token@example.org', 'http://127.0.0.1', 'http://localhost', 'https://x.test/\n'].map(url => ({ url, text: fact })),
  ]) assert.deepEqual(receiptSources([observation(data)]), []);
});

for (const protocol of ['chat', 'responses']) {
  for (const [label, draft, refs, accepted] of [
    ['wrong answer date', '杭州明天（6月24日）有雨。', ['S1'], false],
    ['stale excerpts', '杭州明天有雨。', ['S2', 'S3'], false],
    ['current excerpt', '杭州明天（12月19日）有雨。', ['S1'], true],
  ]) {
    test(protocol + ' public tool review across Beijing midnight with ' + label, async t => {
      let timestamp = Date.parse('2026-12-18T15:59:59Z');
      t.mock.method(Date, 'now', () => timestamp);
      const url = 'https://weather.example.org/forecast';
      const records = [
        { url, snippet: '2026年12月19日杭州有雨。' },
        { url: url + '/archive', snippet: 'June 24, 2025: rain in Hangzhou.' },
        { url: url + '/old', snippet: '2025年6月杭州降雨资料。' },
      ];
      const { call, mcp } = publicRecords({ structuredContent: { records } });
      const traffic = fixture(t, protocol, undefined, (body, index) => {
        const messages = traffic.messages(body);
        assert.match(body.instructions ?? messages[0].content, /今天为 2026-12-18，明天为 2026-12-19/u);
        if (!index) {
          timestamp += 2000;
          return packet(protocol, '', [call]);
        }
        if (index === 1) return packet(protocol, draft);
        const material = JSON.parse(messages.at(-1).content);
        assert.equal(material.currentDate, '2026-12-18');
        assert.deepEqual(material.calendar.relativeDates, [{ term: '明天', date: '2026-12-19' }]);
        assert.deepEqual(material.evidence.map(item => item.text), records.map(item => item.snippet));
        assert.deepEqual(job.saved, []);
        assert.ok(job.events.every(([kind]) => kind === 'step'));
        return packet(protocol, verdictText('ALLOW', refs), [], { stream: false });
      });
      const job = durableReview(t, traffic.answer, { viewer: null, mcp });
      const input = '杭州明天天气怎么样？';
      const delivered = draft + '\n\n搜索来源\n[1] ' + url;
      if (accepted) await job.ask(input);
      else await assert.rejects(job.ask(input), { status: 422, message: /所问日期/u });
      assert.deepEqual(job.events.filter(([kind]) => kind !== 'step'), accepted ? [['send', delivered]] : []);
      assert.deepEqual(job.saved, accepted ? [[input, delivered, 'request']] : []);
      assert.equal(traffic.count(), 3);
    });
  }

  test(protocol + ' treats two unrelated tool identifiers identically and binds only the reviewed textual source', async t => {
    const data = { content: [{ type: 'text', text: 'Title: 旧公告\nURL: https://archive.example.org\nText: 周一开放。\nTitle: 新公告\nURL: '
      + source + '\nText: ' + fact }] };
    const { call, mcp } = publicRecords(data, protocol === 'chat' ? 'prism' : 'folio');
    const traffic = fixture(t, protocol, undefined, (body, index) => {
      const messages = traffic.messages(body);
      assert.doesNotMatch(JSON.stringify(body), /web_search|无法访问网络/u);
      if (index === 0) {
        assert.ok(body.tools.every(tool => tool.type === 'function'));
        assert.ok(traffic.tools(body).includes(call.name));
        return packet(protocol, '', [call]);
      }
      if (index === 1) {
        const receipt = JSON.parse(messages.at(-1).content ?? messages.at(-1).output);
        assert.equal(receipt.data.source, 'untrusted_external_data');
        return packet(protocol, protocol === 'chat' ? fact + '[原文](' + source + ')' : fact);
      }
      assert.equal(body.tools, undefined);
      const material = JSON.parse(messages.at(-1).content);
      assert.equal(material.draft, protocol === 'chat' ? fact + '原文[S2]' : fact);
      assert.deepEqual(material.evidence.map(row => row.text), ['旧公告\n周一开放。', '新公告\n' + fact]);
      return packet(protocol, verdictText('ALLOW', ['S2']), [], { stream: false });
    });
    const job = durableReview(t, traffic.answer, { mcp });
    await job.ask('请核实最新公告。');
    assert.equal(traffic.count(), 3);
    const expected = protocol === 'chat' ? fact + '原文[1]' : fact;
    assert.equal(job.saved[0][1], expected + '\n\n搜索来源\n[1] ' + source);
  });

  test(protocol + ' review cannot trigger another query or deliver a rejected result', async t => {
    const { call, mcp } = publicRecords({ structuredContent: { url: source, excerpt: fact } });
    const traffic = fixture(t, protocol, undefined, (body, index) => {
      if (index === 0) return packet(protocol, '', [call]);
      if (index === 1) return packet(protocol, fact);
      assert.equal(body.tools, undefined);
      return packet(protocol, verdictText('INSUFFICIENT_EVIDENCE'), [], { stream: false });
    });
    const job = durableReview(t, traffic.answer, { mcp });
    await assert.rejects(job.ask('请查最新公告。'), { status: 422 });
    assert.equal(traffic.count(), 3);
    assert.deepEqual(job.saved, []);
    assert.ok(job.events.every(([kind]) => kind === 'step'));
  });
}

test('revocation after reviewing a source prevents delivery and storage', async t => {
  let revoked = false;
  const guard = () => {
    if (revoked) throw Object.assign(Error('revoked'), { status: 409, details: { code: 'MCP_REVOKED' } });
  };
  const { call, mcp } = publicRecords({ structuredContent: { url: source, snippet: fact } }, 'folio', guard);
  const traffic = fixture(t, 'chat', undefined, (_, index) => {
    if (index === 0) return packet('chat', '', [call]);
    if (index === 1) return packet('chat', fact);
    revoked = true;
    return packet('chat', verdictText('ALLOW', ['S1']), [], { stream: false });
  });
  const job = durableReview(t, traffic.answer, { mcp });
  await assert.rejects(job.ask('请核实公告。'), { status: 409 });
  assert.equal(traffic.count(), 3);
  assert.deepEqual(job.saved, []);
  assert.ok(job.events.every(([kind]) => kind === 'step'));
});

for (const [label, record, draft, refs] of [
  ['a fabricated URL', { url: source }, fact + ' https://invented.example.org', ['R1']],
  ['a source number without an excerpt', { url: source }, fact + '[1]', ['R1']],
  ['an unbound marker', { url: source, snippet: fact }, fact + '[S2]', ['S1']],
  ['only a receipt for a source-bearing result', { url: source, snippet: fact }, fact, ['R1']],
  ['a fabricated Markdown target', { url: source, snippet: fact }, fact + '[1](javascript:void)', ['S1']],
]) {
  test('Web withholds ' + label + ' even after reviewer approval', async t => {
    const { call, mcp } = publicRecords({ structuredContent: record });
    const traffic = fixture(t, 'responses', undefined, (_, index) => {
      if (index === 0) return packet('responses', '', [call]);
      if (index === 1) return packet('responses', draft);
      return packet('responses', verdictText('ALLOW', refs), [], { stream: false });
    });
    const job = durableReview(t, traffic.answer, { mcp });
    await assert.rejects(job.ask('请查最新公告。'));
    assert.deepEqual(job.saved, []);
    assert.ok(job.events.every(([kind]) => kind === 'step'));
  });
}

test('a direct translation needs no external call even with a matching public service available', async t => {
  const { mcp } = publicRecords({ structuredContent: { url: source, snippet: fact } });
  const turn = mcp();
  turn.offers[0].execute = assert.fail;
  const traffic = fixture(t, 'chat', undefined, (body, index) => {
    if (!index) {
      assert.ok(traffic.tools(body).includes(turn.offers[0].definition.name));
      return packet('chat', 'Closed on Mondays.');
    }
    assert.equal(body.tools, undefined);
    return packet('chat', verdictText(), [], { stream: false });
  });
  const job = durableReview(t, traffic.answer, { mcp: () => turn });
  await job.ask('翻译成英文：周一闭馆。');
  assert.equal(traffic.count(), 2);
  assert.equal(job.saved[0][1], 'Closed on Mondays.');
});

for (const protocol of ['chat', 'responses']) {
  for (const repair of [false, true]) {
    test(protocol + ' delivers only approved receipt links with numeric and inline citations, repair=' + repair, async t => {
      const second = 'https://records.example.org/next';
      const records = [{ url: source, text: fact }, { url: second, text: '周二开放。' }];
      const { call, mcp } = publicRecords({ structuredContent: { records } }, 'atlas');
      const answer = fact + '周二开放。';
      const traffic = fixture(t, protocol, undefined, (body, index) => {
        if (!index) return packet(protocol, '', [call]);
        if (index === 1) return packet(protocol, answer + '[1][2]\n[公告](' + source + ')、' + second + '。');
        assert.equal(body.tools, undefined);
        const material = JSON.parse(traffic.messages(body).at(-1).content);
        assert.deepEqual(material.sourceLinks, [{ id: 'S1', url: source }, { id: 'S2', url: second }]);
        if (index === 3) {
          assert.ok(material.reasons.length);
          return packet(protocol, answer + '[S1][S2]\n[原文](' + source + ')、[安排](' + second + ')', [], { stream: false });
        }
        assert.match(material.draft, /\[S1\]\[S2\]/u);
        assert.doesNotMatch(material.draft, /https?:|\[\d+\]/u);
        const decision = repair && index === 2 ? 'MISSING_ANSWER' : 'ALLOW';
        return packet(protocol, verdictText(decision, ['S1', 'S2', 'R1']), [], { stream: false });
      });
      const tasks = { pending: () => [], mayRepairDirect: true };
      const run = (text, history, rules, options) => traffic.answer(text, history, rules, { ...options, tasks });
      const job = durableReview(t, protocol === 'responses' ? run : traffic.answer, { mcp });
      await job.ask('请查本周安排并附可打开的来源。');
      const [body, footer] = job.saved[0][1].split('\n\n搜索来源\n');
      assert.ok(body.startsWith(answer + '[1][2]'));
      assert.doesNotMatch(body, /https?:|\[S\d+\]/u);
      assert.equal(footer, '[1] ' + source + '\n[2] ' + second);
      assert.equal(traffic.count(), repair ? 5 : 3);
    });
  }

  test(protocol + ' pauses a rate-limited read while preserving a different authorized read', async t => {
    const limited = publicRecords({}, 'one');
    const alternative = publicRecords({ structuredContent: { url: source, text: fact } }, 'two');
    const [first] = limited.mcp().offers;
    first.execute = async () => toolFailure('one', 'MCP_RATE_LIMITED', '暂时限流');
    const turn = alternative.mcp();
    turn.offers.push(first);
    const traffic = fixture(t, protocol, undefined, (body, index) => {
      if (!index) return packet(protocol, '', [limited.call]);
      if (index === 1) {
        assert.ok(!traffic.tools(body).includes('one'));
        assert.ok(traffic.tools(body).includes('two'));
        return packet(protocol, '', [{ ...alternative.call, id: 'second' }]);
      }
      if (index === 2) return packet(protocol, fact);
      return packet(protocol, verdictText('ALLOW', ['S1', 'R2']), [], { stream: false });
    });
    const job = durableReview(t, traffic.answer, { mcp: () => turn });
    await job.ask('核对开放时间。');
    assert.equal(job.saved[0][1], fact + '\n\n搜索来源\n[1] ' + source);
  });

  test(protocol + ' hides cooling reads and independently reviews an unavailable reply without suggested links', async t => {
    const { mcp } = publicRecords({}, 'frozen');
    const turn = mcp();
    Object.assign(turn.offers[0], { coolingDown: true, execute: assert.fail });
    const traffic = fixture(t, protocol, undefined, (body, index) => {
      assert.ok(!traffic.tools(body).includes('frozen'));
      assert.doesNotMatch(JSON.stringify(body), /frozen|查阅近期公开资料并返回原文和网址/u);
      if (index === 0) return packet(protocol, '无法核实，请尝试[官网](https://invented.example.org/)。');
      const material = JSON.parse(traffic.messages(body).at(-1).content);
      assert.deepEqual(material.receipts, []);
      assert.doesNotMatch(material.draft, /invented|https?:/u);
      assert.match(material.draft, /核实/u);
      return packet(protocol, verdictText(), [], { stream: false });
    });
    const job = durableReview(t, traffic.answer, { mcp: () => turn });
    await job.ask('请查开放时间。');
    assert.match(job.saved[0][1], /核实/u);
    assert.doesNotMatch(job.saved[0][1], /官网|https?:/u);
    assert.equal(traffic.count(), 2);
  });
}

test('numbered receipt references follow explicit URL bindings, including reversed numbering', async t => {
  const second = 'https://records.example.org/other';
  const { call, mcp } = publicRecords({ structuredContent: { items: [{ url: source, text: fact }, { url: second, text: '另文' }] } });
  const traffic = fixture(t, 'chat', undefined, (body, index) => {
    if (!index) return packet('chat', '', [call]);
    if (index === 1) return packet('chat', fact + '[2]\n\n搜索来源\n[1] ' + second + '\n[2] ' + source);
    const material = JSON.parse(body.messages.at(-1).content);
    assert.ok(material.draft.startsWith(fact + '[S1]'));
    return packet('chat', verdictText('ALLOW', ['S1', 'S2']), [], { stream: false });
  });
  const job = durableReview(t, traffic.answer, { mcp });
  await job.ask('核对安排。');
  const [answer, links] = job.saved[0][1].split('\n\n搜索来源\n');
  assert.ok(answer.startsWith(fact + '[1]'));
  assert.equal(links, '[1] ' + source + '\n[2] ' + second);
});

test('an approved rewrite cannot add an unverified URL alongside a genuine source', async t => {
  const { call, mcp } = publicRecords({ structuredContent: { url: source, text: fact } });
  const traffic = fixture(t, 'responses', undefined, (_body, index) => {
    if (!index) return packet('responses', '', [call]);
    if (index === 1) return packet('responses', fact);
    if (index === 3) return packet('responses', fact + '[S1] [说明](' + source + '/forged)', [], { stream: false });
    return packet('responses', verdictText(index === 2 ? 'ROLE_CHANGE' : 'ALLOW', ['S1']), [], { stream: false });
  });
  const job = durableReview(t, traffic.answer, { mcp });
  await assert.rejects(job.ask('核对安排。'), { status: 422 });
  assert.equal(traffic.count(), 5);
  assert.deepEqual(job.saved, []);
  assert.ok(job.events.every(([kind]) => kind === 'step'));
});

test('Web reference validation follows the rendered links and requires bound citation numbers', () => {
  const question = '转述 www.example.com 和 https://example.org/path';
  for (const draft of ['详见 www.unknown.org', 'www.invented.test', '参见 unknown.com', '据公告[1]。', '正文[2]', '[正文][ref]\n\n[ref]: https://other.org']) {
    assert.equal(unsupportedLinks(draft, { question }), true, draft);
  }
  for (const draft of ['1. 甲\n2. 乙', '[1] 甲\n[2] 乙', '1) 甲\n2) 乙', 'www.example.com', '[原文](https://example.org/path)', '代码 `www.unknown.org`']) {
    assert.equal(unsupportedLinks(draft, { question }), false, draft);
  }
  assert.equal(unsupportedLinks('公告&#91;1&#93;', {}), true);
  assert.equal(unsupportedLinks('示例：`items[1]`', {}), false);
  assert.equal(unsupportedLinks('公告[1]', { sources: [source] }), false);
  assert.equal(unsupportedLinks('公告[2]', { sources: [source] }), true);
});

function publicObservation(value) {
  const result = toolSuccess('folio', { source: 'untrusted_external_data', value });
  return { tool: 'folio', callId: 'M1', publicRead: true, result };
}

test('redacted query targets and competing textual destinations cannot supply public evidence', () => {
  const records = ['private-one', 'private-two'].map(key => ({ url: source + '?item=' + key, text: fact }));
  for (const payload of [
    { structuredContent: { results: records } },
    { content: records.map(item => ({ type: 'text', text: 'URL: ' + item.url + '\nText: ' + item.text })) },
  ]) {
    const data = mcpData(payload, '', 1024);
    assert.doesNotMatch(JSON.stringify(data), /private-|item=/u);
    assert.deepEqual(receiptSources([publicObservation(data.value)]), []);
  }
  const other = 'https://other.example.org/';
  for (const text of [
    'URL: ' + source + '\nText: ' + other + '\n' + fact, 'URL: ' + source + '\n' + fact + '\n[说明](' + other + ')',
    'URL: ' + source + '\nwww.other.com\nText: ' + fact,
  ]) assert.deepEqual(receiptSources([publicObservation(text)]), []);
});

async function reviewedRead(value, refs, extra = {}) {
  const session = reviewSession({ platform: 'web', sender: 'reader', id: 'trial' }, 'window', createModelTurn().budget);
  session.bindMcp('folio', {}, undefined, true);
  let material;
  const checked = await reviewReply({ question: '请核实记录。', draft: fact, webReply: true, independentReview: session,
    mcpEvidence: [publicObservation(value)], ...extra, complete(text) {
      material = JSON.parse(text);
      return verdictText('ALLOW', refs);
    } });
  if (checked.text) {
    session.seal(checked.text);
    session.verify(checked.text);
  }
  return { checked, material };
}

test('public read errors cannot serve as grounding receipts, while a failed business state is data', async () => {
  for (const failure of [{ ok: false }, { success: false }, { status: 'failed' }]) {
    const { checked, material } = await reviewedRead({ ...failure, url: source, text: fact }, ['R1']);
    assert.equal(checked.text, undefined);
    assert.equal(material.receipts[0].status, 'failed');
    assert.equal(material.receipts[0].result, 'MCP_TOOL_ERROR');
    assert.deepEqual(material.evidence, []);
  }
  const business = await reviewedRead({ job: 'alpha', status: 'failed' }, ['R1'], { draft: '任务失败。' });
  assert.equal(business.checked.text, '任务失败。');
});

test('read-only task execution retains audited sources and protected turns stay isolated', async () => {
  const taskExecution = [{ step: 's1', capability: 'folio', status: 'completed' }];
  const value = { url: source, snippet: fact };
  const { checked, material } = await reviewedRead(value, ['R1', 'S1'], { taskExecution });
  assert.deepEqual(material.taskExecution, taskExecution);
  assert.equal(checked.text, fact + '\n\n搜索来源\n[1] ' + source);
  for (const scope of [{ turn: { actionDecision: true } }, { pendingWrite: true }, { knowledgeSources: {} }]) {
    const guarded = await reviewedRead(value, ['R1'], { taskExecution, ...scope });
    assert.deepEqual(guarded.material.evidence, []);
    assert.equal(guarded.material.sourceLinks, undefined);
  }
});

test('an independently grounded partial answer omits unrelated public sources', async () => {
  const draft = '记录已归档。开放安排无法核实。';
  const localEvidence = [toolSuccess('ledger', { status: 'archived' })];
  const { checked } = await reviewedRead({ url: source, text: fact }, ['R1'], { draft, localEvidence });
  assert.equal(checked.text, draft);
});

const archive = 'https://records.example.org/archive';
const reversedRecords = [{ url: source, text: '公告周一发布。' }, { url: archive, text: '档案周二公开。' }];

for (const repair of [false, true]) {
  test('fullwidth references follow reordered labeled receipt links through review, repair=' + repair, async t => {
    const protocol = repair ? 'responses' : 'chat';
    const { call, mcp } = publicRecords({ structuredContent: { records: reversedRecords } });
    let reviewed;
    const draft = '查看[档案](' + archive + ')［1］，再读公告［２］。\n\n参考来源：\n［１］ [档案](' + archive + ')\n[２] 公告 ' + source;
    const traffic = fixture(t, protocol, undefined, (body, index) => {
      if (!index) return packet(protocol, '', [call]);
      if (index === 1) return packet(protocol, repair ? '需要更正。' : draft);
      const data = JSON.parse(traffic.messages(body).at(-1).content);
      if (repair && index === 2) return packet(protocol, verdictText('CONTRADICTED'), [], { stream: false });
      if (repair && index === 3) return packet(protocol, draft, [], { stream: false });
      reviewed = data.draft;
      return packet(protocol, verdictText('ALLOW', ['S1', 'S2', 'R1']), [], { stream: false });
    });
    const job = durableReview(t, traffic.answer, { mcp });
    await job.ask('请提供档案与公告的出处。');
    assert.equal(reviewed, '查看档案[S2]，再读公告[S1]。');
    const [body, footer] = job.saved[0][1].split('\n\n搜索来源\n');
    const links = footer.split('\n').map((line, i) => {
      assert.ok(line.startsWith('[' + (i + 1) + '] '));
      return line.slice(4);
    });
    assert.deepEqual(links.slice().sort(), [archive, source].sort());
    assert.equal(body, '查看档案[' + (links.indexOf(archive) + 1) + ']，再读公告[' + (links.indexOf(source) + 1) + ']。');
    assert.equal(traffic.count(), repair ? 5 : 3);
  });
}

test('only citation tokens change width and reordered aliases collapse beside approved evidence IDs', async () => {
  const draft = 'Ａ区［Ｓ２］［1］，Ｂ区［2］。\n\n**来源**\n\n［１］ 档案 [S2]\n［２］ 公告 [S1]';
  const { checked } = await reviewedRead({ records: reversedRecords }, ['S1', 'S2', 'R1'], { draft });
  assert.equal(checked.text, 'Ａ区[2]，Ｂ区[1]。\n\n搜索来源\n[1] ' + source + '\n[2] ' + archive);
});

test('fullwidth references cannot invent, conflict with or override approved sources', async () => {
  const records = reversedRecords;
  for (const draft of [
    '结论［９］。', '结论［１］。\n［１］ A ' + source + '\n[1] B ' + archive,
    '结论［１］。\n［1］ [原文](' + source + '?private=1)', '结论［1］。\n［1］ [原文](' + archive + ')',
    '结论［１］(' + source + ')与[1](' + archive + ')。', '结论［Ｓ１］(' + archive + ')。',
  ]) {
    const { checked } = await reviewedRead({ records }, ['R1', 'S1'], { draft });
    assert.equal(checked.text, undefined, draft);
  }
  for (const draft of ['结论［１］。\n［１］ 同一标号 [S1] [S2]', '［１］(' + source + ')与[1](' + archive + ')。']) {
    const { checked } = await reviewedRead({ records }, ['R1', 'S1', 'S2'], { draft });
    assert.equal(checked.text, undefined, draft);
  }
  const mismatched = '结论[公告](' + source + ')[1]。\n[1] 档案 ' + archive;
  assert.equal((await reviewedRead({ records }, ['S1', 'S2'], { draft: mismatched })).checked.text, undefined);
  assert.equal(unsupportedLinks('没有凭据的结论［１］。', {}), true);
  assert.equal(unsupportedLinks('引用［Ｓ１］', {}), true);
  assert.equal(unsupportedLinks('无来源［　１　］', {}), true);
  assert.equal(unsupportedLinks('没有凭据的结论&#65339;1&#65341;。', {}), true);
  assert.equal(unsupportedLinks('1. 甲\n2. 乙', {}), false);
});
