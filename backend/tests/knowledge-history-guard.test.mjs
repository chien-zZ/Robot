import { verdictText } from './review-packets.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { passageFingerprint, projectKnowledgeHistory } from '../knowledge-history.mjs';
import { reviewReply } from '../reply-review.mjs';
import { replyRuntime } from '../reply.mjs';
import { webConversation } from '../web-threads.mjs';
import { fixture, packet, reply } from './knowledge-handoff-fixture.mjs';

const doc = 'a'.repeat(32);
// workflow.reference() for the exact row, including the supplementary character and newline.
const source = doc + ':1:b4c80e7b459c26c06131fafe5cc6e7f2b6c9a87bbf5ecda5ac3896071dffdb36';
const chunk = { source, document_id: doc, filename: '🌱.md', ordinal: '1', page: null, line_start: 2, line_end: 3,
  text: '私有内容。\n第二行。', updated: false };
const history = () => ({ question: '旧问题', reply: '私有内容。[1]\n\n资料来源\n[1] 原件', knowledge_sources: [source] });
const window = '["web","web-chat","friend","reader"]';

for (const state of ['current', 'revoked', 'replaced', 'revoked during audit']) {
  test('later model dispatch checks ' + state + ' history after generation', async t => {
    let visible = [chunk];
    const saved = [], delivered = [];
    const query = async (sql, args) => {
      if (sql.includes('FROM conversation_turns t')) return { rows: [history()] };
      if (sql.includes('FROM unnest(')) return { rows: visible };
      if (sql.startsWith('INSERT INTO conversation_turns')) {
        saved.push(args[2]);
        return { rows: [{ turn: 2 }] };
      }
      return { rows: [] };
    };
    const runtime = replyRuntime({ query, connect: async () => ({ query, release() {} }) });
    t.after(() => runtime.close());
    const traffic = fixture(t, 'chat', undefined, (body, index) => {
      assert.match(JSON.stringify(body.messages), /私有内容/u);
      if (state === 'revoked' || (state === 'revoked during audit' && index === 1)) visible = [];
      if (state === 'replaced') visible = [{ source, updated: true }];
      return packet('chat', index ? verdictText() : '你好。', [], { stream: Boolean(body.stream) });
    });
    const handler = runtime.handler({ reply, web: { friends: ['reader'] } },
      (text, _config, ...args) => traffic.answer(text, ...args), reviewReply);
    const event = { ...webConversation('reader'), sender: 'reader', text: '你好', webReserved: true, id: 'turn', turn: { memory: {} } };
    const result = handler(event, answer => delivered.push(answer));
    if (state === 'current') {
      await result;
      assert.deepEqual(delivered, ['你好。']);
      assert.equal(traffic.count(), 2);
    } else {
      await assert.rejects(result, { status: 409 });
      assert.equal(traffic.count(), state === 'revoked during audit' ? 2 : 1);
      assert.deepEqual(delivered, []);
    }
    assert.deepEqual(saved, delivered);
  });
}

test('changed passage metadata preserves readback but excludes the turn from model context', async () => {
  for (const change of [{ filename: 'other' }, { page: 1 }, { line_start: 1 }, { line_end: 4 }]) {
    const db = { query: async () => ({ rows: [{ ...chunk, ...change }] }) };
    const [turn] = await projectKnowledgeHistory(db, window, [history()]);
    assert.deepEqual(turn, { question: '旧问题', reply: history().reply, citationStates: ['unavailable'] });
    assert.deepEqual(await projectKnowledgeHistory(db, window, [history()], {}), []);
  }
});

test('mixed bindings retain original positions and never supply partial model history', async () => {
  const other = letter => source.replace(doc, letter.repeat(32));
  const refs = [source, other('b'), null, other('c'), other('d'), 'invalid', other('e'), source];
  const answer = '**原答**[1][2]\n\n资料来源\n[1] 原件\n[2] 旧件';
  const mixed = () => ({ answer, error: null, knowledge_sources: refs });
  const db = { query: async (_sql, [keys]) => {
    assert.deepEqual(keys, [source, other('b'), other('c'), other('d'), other('e')]);
    return { rows: [
      { source: other('d'), deleted: true },
      { source: other('c'), restricted: true, updated: true },
      chunk,
      { source: other('b'), updated: true },
    ] };
  } };
  const citationStates = ['available', 'updated', 'unavailable', 'restricted', 'deleted', 'unavailable', 'unavailable', 'available'];
  const ordinary = { question: '普通问题', reply: '普通答复' };
  const current = { question: '旧问题', reply: history().reply };
  const records = () => [mixed(), history(), { ...ordinary }, { reply: '旧资料', knowledge_sources: [] }];
  assert.deepEqual(await projectKnowledgeHistory(db, window, records()), [
    { answer, error: null, citationStates }, current, ordinary, { reply: '旧资料', citationStates: [] },
  ]);
  assert.deepEqual(await projectKnowledgeHistory(db, window, records(), {}), [current, ordinary]);
});

test('uncited clarifications keep candidate states private and recheck all bindings before dispatch', async () => {
  const other = { ...chunk, ordinal: '2' };
  other.source = doc + ':2:' + passageFingerprint(other);
  const text = '请补充以下信息后再查询：日期。';
  const records = () => ['reply', 'answer'].map(field => ({ [field]: text, knowledge_sources: [source, other.source] }));
  const expected = [{ reply: text }, { answer: text }];
  const session = {};
  let candidates = [chunk, other];
  const db = { query: async (_sql, [keys]) => ({ rows: candidates.filter(row => keys.includes(row.source)) }) };
  assert.deepEqual(await projectKnowledgeHistory(db, window, records(), { pool: db, session }), expected);
  await session.assertHistory();
  candidates = [chunk, { source: other.source, restricted: true }];
  assert.deepEqual(await projectKnowledgeHistory(db, window, records()), expected);
  assert.deepEqual(await projectKnowledgeHistory(db, window, records(), {}), []);
  await assert.rejects(session.assertHistory(), { status: 409 });
});

test('an unavailable lookup leaves saved text intact and blocks model use', async () => {
  const failure = Error('synthetic lookup failure');
  const db = { query: async () => { throw failure; } };
  assert.deepEqual(await projectKnowledgeHistory(db, window, [history()]), [
    { question: '旧问题', reply: history().reply, citationStates: ['unavailable'] },
  ]);
  await assert.rejects(projectKnowledgeHistory(db, window, [history()], {}), failure);
});

test('ordinary answers keep headings, clarification text and reminder follow-ups in knowledge mode', async () => {
  const plain = ['正文\n\n资料来源\n说明', '请补充以下信息后再查询：日期。', '已取消提醒。'];
  const db = { query: assert.fail };
  for (const field of ['answer', 'reply']) {
    const records = plain.map(text => ({ [field]: text, knowledge_sources: null, mode: 'knowledge' }));
    records.push({ [field]: '旧资料', knowledge_sources: [] });
    const actual = await projectKnowledgeHistory(db, window, records);
    assert.deepEqual(actual, [...plain.map(text => ({ [field]: text, mode: 'knowledge' })), { [field]: '旧资料', citationStates: [] }]);
  }
});
