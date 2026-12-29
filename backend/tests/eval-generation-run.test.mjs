import assert from 'node:assert/strict';
import test from 'node:test';
import { options } from '../eval/generation/cli.mjs';
import { corpus, instructions } from '../eval/generation/corpus.mjs';
import { runGeneration } from '../eval/generation/run.mjs';

const base = 'https://synthetic.invalid/v1';
const model = 'private-model';

function fixture(protocol, fetch) {
  const candidate = { base, model, protocol, webSearch: true, reasoningEffort: 'high', secret: 'private-key' };
  return {
    fetch,
    settings: {
      pool: [{ ...candidate, enabled: false, model: 'disabled' }, candidate],
      reviewPool: [{ ...candidate, model: 'reviewer' }],
      systemPrompt: 'private-prompt',
    },
  };
}

const chat = content => ({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] });
const responses = text => ({
  status: 'completed',
  output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
});

test('offline controls never dispatch and show every dimension on both splits', async () => {
  for (const split of ['development', 'held-out']) {
    for (const negative of [true, false]) {
      const report = await runGeneration({ split, negative });
      assert.equal(report.simulated, true);
      assert.equal(report.modelQualityMeasured, false);
      assert.equal(report.control, negative ? 'negative' : 'positive');
      assert.deepEqual(report.requests, { used: 0, budget: 0 });
      assert.equal(report.rows.length, corpus(split).length);
      assert.equal(Object.keys(report.byDimension).length, 8);
      for (const group of [report.summary, ...Object.values(report.byDimension)]) {
        assert.equal(group.coverage.rate, 1);
        assert.equal(group.total, group[negative ? 'failed' : 'passed']);
        assert.equal(group.fullRate.rate, negative ? 0 : 1);
        assert.equal(group.judgedRate.rate, group.fullRate.rate);
      }
    }
  }
});

for (const protocol of ['chat', 'responses']) {
  test(protocol + ' sends only frozen messages and scores complete answers without leaking payloads', async () => {
    for (const split of ['development', 'held-out']) {
      const tasks = corpus(split);
      const calls = [];
      const provider = fixture(protocol, async (url, init) => {
        const task = tasks[calls.length];
        calls.push({ url, init });
        const text = calls.length % 2 ? task.answer : task.negative;
        const packet = protocol === 'chat' ? chat(text) : responses(text);
        return Response.json({ ...packet, extra: 'private-response' });
      });
      const report = await runGeneration({ live: true, split, budget: tasks.length, question: 'private-text' }, provider);
      assert.equal(report.simulated, true);
      assert.equal(report.modelQualityMeasured, false);
      assert.equal(report.protocol, protocol);
      assert.equal(report.summary.passed, tasks.length / 2);
      assert.equal(report.summary.failed, tasks.length / 2);
      assert.equal(report.requests.used, tasks.length);
      assert.equal(calls.length, tasks.length);
      for (const [i, { url, init }] of calls.entries()) {
        assert.equal(init.redirect, 'error');
        assert.equal(init.method, 'POST');
        assert.ok(init.signal instanceof AbortSignal);
        assert.equal(init.headers.authorization, 'Bearer synthetic-only');
        const user = { role: 'user', content: tasks[i].question };
        const body = JSON.parse(init.body);
        assert.ok(!init.body.includes(tasks[i].id));
        if (protocol === 'chat') {
          assert.equal(url, base + '/chat/completions');
          assert.deepEqual(body, { model, reasoning_effort: 'high', messages: [{ role: 'system', content: instructions }, user] });
        } else {
          assert.equal(url, base + '/responses');
          assert.deepEqual(body, { model, reasoning: { effort: 'high' }, input: [user], instructions, store: false });
        }
      }
      assert.doesNotMatch(JSON.stringify(report), /private-|synthetic|\.invalid|authorization|question|answer|negative/u);
    }
  });
}

test('opt-in and a bounded integer budget are mandatory before configuration or dispatch', async () => {
  const calls = [];
  const provider = fixture('chat', () => calls.push(true));
  for (const budget of [undefined, null, 0, -1, 1.2, '2', 17, Infinity]) {
    await assert.rejects(runGeneration({ split: 'held-out', live: true, budget }, provider));
  }
  for (const args of [{ budget: 1 }, { live: 'true', budget: 1 }, { live: true, budget: 1, negative: true }]) {
    await assert.rejects(runGeneration(args, provider));
  }
  for (const args of [['--live', '--budget', '1e1'], ['--budget', '1', '--budget', '2'], ['--prompt', '私有输入'], ['--mode', 'off']]) {
    assert.throws(() => options(args));
  }
  for (const url of ['http://synthetic.invalid', base + '?key=x', 'https://a:b@synthetic.invalid', base + '#x']) {
    provider.settings.pool[1].base = url;
    await assert.rejects(runGeneration(options(['--live', '--budget', '1']), provider));
  }
  assert.deepEqual(calls, []);
});

test('failed requests consume budget once, with full and judged denominators kept separate', async () => {
  const results = [
    () => Response.json(chat('松、柏、杉')),
    () => Response.json(chat('青禾')),
    () => new Response('private-http', { status: 503 }),
    () => { throw new Error('private-transport'); },
    () => { throw new DOMException('private-timeout', 'TimeoutError'); },
    () => new Response('private-invalid'),
    () => Response.json({ choices: [] }),
    () => new Response('x'.repeat(1024 * 1024 + 1)),
  ];
  let count = 0;
  const report = await runGeneration({ live: true, budget: results.length }, fixture('chat', () => results[count++]()));
  assert.equal(count, 8);
  assert.deepEqual(report.requests, { budget: 8, used: 8 });
  assert.deepEqual(report.summary, {
    total: 32, attempted: 8, passed: 1, failed: 1, invalid: 6, skipped: 24, judged: 2,
    coverage: { n: 2, d: 32, rate: 2 / 32 },
    fullRate: { n: 1, d: 32, rate: 1 / 32 },
    judgedRate: { n: 1, d: 2, rate: 0.5 },
  });
  assert.deepEqual(report.rows.slice(2, 8).map(item => item.reason), [
    'http_error', 'transport_error', 'timeout', 'invalid_envelope', 'invalid_envelope', 'response_too_large',
  ]);
  assert.ok(report.rows.slice(8).every(row => row.status === 'skipped' && row.reason === 'budget_exhausted'));
  assert.equal(report.byDimension.grounded.judgedRate.rate, null);
  assert.doesNotMatch(JSON.stringify(report), /private-|青禾|松、柏、杉/u);
});

test('unusable envelopes never pass with a matching text fragment or dispatch tools', async () => {
  for (const protocol of ['chat', 'responses']) {
    const text = corpus('held-out')[0].answer;
    const valid = protocol === 'chat' ? chat(text) : responses(text);
    const packets = protocol === 'chat' ? [
      chat(''), chat('错误</think>' + text),
      { choices: [{ ...valid.choices[0], index: 1 }] },
      { choices: [{ message: valid.choices[0].message }] },
      { choices: [{ ...valid.choices[0], delta: { tool_calls: [{ function: { name: 'propose_task' } }] } }] },
      { choices: [{ ...valid.choices[0], finish_reason: 'length' }] },
      { choices: [{ message: { content: text, tool_calls: [{}] }, finish_reason: 'stop' }] },
      { choices: [...valid.choices, ...valid.choices] },
    ] : [
      responses(' '), responses(text + '<think>错误'),
      { ...valid, status: 'incomplete' },
      { ...valid, incomplete_details: { reason: 'max_output_tokens' } },
      { ...valid, output: [...valid.output, { type: 'web_search_call' }] },
      { ...valid, output: [...valid.output, { type: 'message', content: [{ type: 'refusal' }] }] },
    ];
    for (const packet of packets) {
      let count = 0;
      const provider = fixture(protocol, () => {
        count++;
        return Response.json(packet);
      });
      const report = await runGeneration(options(['--live', '--held-out', '--budget', '1']), provider);
      assert.equal(count, 1);
      assert.equal(report.summary.invalid, 1);
      assert.equal(report.summary.skipped, 15);
      assert.equal(report.summary.fullRate.rate, 0);
      assert.equal(report.summary.judgedRate.rate, null);
      assert.equal(report.byDimension.tool.coverage.rate, 0);
    }
  }
});

test('Responses scores only the normalized final message after commentary', async () => {
  const { answer, negative } = corpus('development')[0];
  for (const [comment, final, expected] of [[negative, answer, 'passed'], [answer, negative, 'failed']]) {
    const packet = responses(final);
    packet.output.unshift({ ...responses(comment).output[0], phase: 'commentary' });
    const provider = fixture('responses', () => Response.json(packet));
    const report = await runGeneration({ live: true, budget: 1 }, provider);
    assert.equal(report.rows[0].status, expected);
  }
});

test('deadline settles unresponsive fetch and stalled body without retry', { timeout: 3000 }, async () => {
  const signals = [];
  let cancelled = false;
  const provider = fixture('chat', (url, { signal }) => {
    signals.push(signal);
    if (signals.length === 1) return new Promise(() => {});
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('{')); },
      cancel() { cancelled = true; },
    }));
  });
  provider.timeoutMs = 10;
  const report = await runGeneration({ live: true, budget: 2 }, provider);
  assert.equal(signals.length, 2);
  assert.ok(signals.every(signal => signal.aborted));
  assert.equal(cancelled, true);
  assert.deepEqual(report.requests, { budget: 2, used: 2 });
  assert.deepEqual(report.rows.slice(0, 2).map(row => row.reason), ['timeout', 'timeout']);
  assert.equal(report.summary.invalid, 2);
  assert.equal(report.summary.skipped, 30);
});
