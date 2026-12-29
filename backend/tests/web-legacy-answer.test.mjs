import { findings, knowledgeProof, verdictText } from './review-packets.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { chatServer } from '../console-api.mjs';
import { makeFleet } from '../console-fleet.mjs';
import { responder } from '../reply.mjs';
import { standaloneWebAnswer } from '../web-legacy-answer.mjs';
import { safetyNotice } from '../web-stream.mjs';
import { accountClient, accountFixture, loginCookie } from './account-fixtures.mjs';

for (const verdict of ['ALLOW', 'POLICY_VIOLATION', 'ALLOW\nPOLICY_VIOLATION']) {
  test(`standalone Web history follows the audit verdict ${JSON.stringify(verdict)}`, async () => {
    const question = '请介绍一下你自己。';
    const draft = '我是回声。';
    const session = { history: [] };
    const modelCalls = [];
    const store = { async answer(_settings, content, history, instructions, options) {
      modelCalls.push(options.modelSession);
      assert.deepEqual(history, []);
      assert.deepEqual(session.history, []);
      if (!instructions) {
        assert.equal(content, question);
        return draft;
      }
      assert.equal(options.purpose, 'audit');
      const input = JSON.parse(content);
      assert.deepEqual([input.history, input.question, input.draft], [[], question, draft]);
      return verdict.includes('\n') ? verdict : verdictText(verdict);
    } };
    const signal = new AbortController().signal;
    const block = new Error('veto');
    const result = standaloneWebAnswer(store, { mode: 'model' }, question,
      { session, messageId: 'message', signal, turn: { block() { throw block; } } });
    if (verdict === 'ALLOW') {
      assert.deepEqual(await result, { answer: draft });
      assert.deepEqual(session.history[0].messages.map(item => item.content), [question, draft]);
    } else {
      await assert.rejects(result, verdict === 'POLICY_VIOLATION' ? block : /审核服务暂时不可用/u);
      assert.deepEqual(session.history, []);
    }
    assert.equal(modelCalls.length, 2);
    assert.equal(modelCalls[0], modelCalls[1]);
  });
}

test('standalone JSON Web rejects a truncated provider approval and leaves history empty', async t => {
  const upstream = 'https://legacy-audit.model.test';
  const settings = { mode: 'model' };
  const answer = responder({ reply: settings }, { LLM_BASE_URL: upstream, LLM_MODEL: 'fixture' });
  const fetchHttp = globalThis.fetch;
  const material = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url !== upstream + '/chat/completions') return fetchHttp(url, options);
    const messages = JSON.parse(options.body).messages.filter(item => item.role !== 'system');
    material.push(messages.map(item => item.content));
    const audit = material.length % 2 === 0;
    const content = audit ? verdictText() : '验证用草稿。';
    return Response.json({ choices: [{ finish_reason: material.length === 2 ? 'length' : 'stop', message: { content } }] });
  });
  const store = { model: () => settings, answer: (_settings, ...args) => answer(...args) };
  const chat = await accountClient(t, chatServer({ store, auth: accountFixture().auth }));
  const cookie = await loginCookie(chat.origin);
  const failed = await chat.post('/api/chat', { question: '第一问' }, cookie);
  assert.equal(failed.status, 502);
  assert.doesNotMatch(await failed.text(), /验证用草稿/u);
  const completed = await chat.post('/api/chat', { question: '第二问' }, cookie);
  assert.equal(completed.status, 200);
  assert.deepEqual(await completed.json(), { answer: '验证用草稿。' });
  assert.deepEqual(material.map(items => items.length), [1, 1, 1, 1]);
  assert.deepEqual(material[2], ['第二问']);
});

for (const useFleet of [false, true]) {
  test(`JSON Web veto returns 422 and retains no draft ${useFleet ? 'through the Web channel' : 'standalone'}`, async t => {
    const calls = [], writes = [];
    const query = async (sql, params) => {
      if (sql.includes('FROM console_accounts')) return { rows: [{ status: 'active', credential_version: 0 }] };
      if (sql.startsWith('INSERT INTO conversation_turns')) {
        writes.push(params.slice(1, 3));
        return { rows: [{ turn: 1 }] };
      }
      return { rows: [], rowCount: 1 };
    };
    const store = { pool: { query, connect: async () => ({ query, release() {} }) }, model: () => ({ mode: 'model' }),
      async answer(_settings, content, history, _rules, { purpose }) {
        calls.push(purpose ?? 'answer');
        assert.deepEqual(history, []);
        if (!purpose) return content === '第一问' ? '候选草稿' : '已审核答复';
        assert.equal(purpose, 'audit');
        const { question, draft } = JSON.parse(content);
        if (question === '第一问') {
          assert.equal(draft, '候选草稿');
          return verdictText('POLICY_VIOLATION');
        }
        assert.equal(draft, '已审核答复');
        return verdictText();
      },
    };
    const fleet = useFleet ? makeFleet([], '.', store) : undefined;
    if (fleet) t.after(() => fleet.close());
    const chat = await accountClient(t, chatServer({ store, channel: fleet?.web, auth: accountFixture().auth }));
    const cookie = await loginCookie(chat.origin);
    const veto = await chat.post('/api/chat', { question: '第一问' }, cookie);
    assert.equal(veto.status, 422);
    assert.deepEqual(await veto.json(), { message: safetyNotice });
    assert.deepEqual(calls, ['answer', 'audit']);
    assert.deepEqual(writes, []);
    const next = await chat.post('/api/chat', { question: '第二问' }, cookie);
    assert.equal(next.status, 200);
    assert.deepEqual(await next.json(), { answer: '已审核答复' });
    assert.deepEqual(calls, ['answer', 'audit', 'answer', 'audit']);
    assert.deepEqual(writes, useFleet ? [['第二问', '已审核答复']] : []);
  });
}
