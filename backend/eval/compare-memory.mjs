import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openApplicationPool } from '../tests/application-postgres.mjs';
import { conversationId, conversationMemory, userText } from '../conversation.mjs';
import { responder } from '../reply.mjs';
import { dialogue, probes, windows } from './memory-zh.mjs';

const { pool: db, close } = await openApplicationPool();
const memory = conversationMemory(db);
const replay = windows.map(window => {
  const key = JSON.stringify(conversationId(window));
  const asUser = text => userText({ ...window, sender: 'member', text }, key);
  const turns = dialogue(window).map(([q, a]) => [asUser(q), a]);
  return { ...window, key, turns, asUser };
});
for (let i = 0; i < replay[0].turns.length; i++) {
  for (const run of replay) await memory.remember(run.key, ...run.turns[i]);
}

const live = process.argv.includes('--model');
const answer = live && responder({ reply: { mode: 'model' } });
// Resume only the interrupted run with the same corpus, implementation, model and prompt.
const checkpoint = process.argv.find(arg => arg.startsWith('--resume='));
const previous = new Map();
if (checkpoint) {
  for (const line of readFileSync(checkpoint.slice('--resume='.length), 'utf8').split(/\r?\n/).filter(s => s.startsWith('{'))) {
    const row = JSON.parse(line);
    previous.set(JSON.stringify([row.name, row.window, row.question]), row.result);
  }
}

async function ask(prompt, history) {
  try { return await answer(prompt, history); }
  catch (error) {
    if (error.name !== 'TimeoutError') throw error;
    return answer(prompt, history);
  }
}
const totals = {};
const jobs = [];
for (const name of ['八轮', '摘要检索']) {
  const tally = { long: 0, near: 0, foreign: 0, chars: 0, answered: 0, longAnswers: 0, unknown: 0 };
  totals[name] = tally;
  for (const run of replay) {
    const baseline = run.turns.slice(-8).flatMap(([q, a]) => [{ role: 'user', content: q }, { role: 'assistant', content: a }]);
    const forbidden = replay.filter(other => other !== run).flatMap(other => other.values);
    for (const probe of probes) {
      const question = run.asUser(probe.question);
      const history = name === '八轮' ? baseline : await memory.history(run.key, question);
      const text = history.map(m => m.content).join('\n');
      tally.chars += text.length;
      tally.foreign += Number(forbidden.some(value => text.includes(value)));
      if (probe.turns.length) {
        const found = probe.turns.every(turn => run.turns[turn - 1].every(content => text.includes(content)));
        tally[probe.values ? 'long' : 'near'] += Number(found);
      }
      if (live) jobs.push(async () => {
        const id = JSON.stringify([name, run.key, probe.question]);
        const result = previous.get(id) ?? await ask(question + ' 只答所问的值，按提问顺序作答；资料不足只答“没有记录”。', history);
        const expected = probe.values?.map(i => run.values[i]) ?? [probe.expected];
        const normalized = result.replace(/[,，\s]/g, '').replace(/9点|9时|九时/g, '九点');
        let index = 0;
        const correct = expected.every(value => {
          const position = normalized.indexOf(value, index);
          index = position + value.length;
          return position >= 0;
        }) && ![...forbidden, ...run.values.filter(value => !expected.includes(value))].some(value => normalized.includes(value));
        tally.answered += Number(correct);
        tally.longAnswers += Number(correct && Boolean(probe.values));
        tally.unknown += Number(correct && !probe.turns.length);
        console.log(JSON.stringify({ name, window: run.key, question: probe.question, expected, result, correct }));
      });
    }
  }
}
await close();
// A small number of parallel requests, keeping both variants on the same model and scoring rule.
await Promise.all(Array.from({ length: 3 }, async () => {
  while (jobs.length) await jobs.shift()();
}));
for (const [name, t] of Object.entries(totals)) {
  console.log(`${name} 远程证据 ${t.long}/25，近程证据 ${t.near}/5，跨窗口混入 ${t.foreign}/35，平均历史字符 ${Math.round(t.chars / 35)}`);
  if (live) console.log(`${name} 模型答对 ${t.answered}/35，历史变更 ${t.longAnswers}/25，未知题 ${t.unknown}/5`);
}
assert.equal(totals['八轮'].long, 0);
assert.equal(totals['摘要检索'].long, 25);
assert.equal(totals['摘要检索'].near, 5);
assert.equal(totals['摘要检索'].foreign, 0);
