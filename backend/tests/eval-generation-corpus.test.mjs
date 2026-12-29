import assert from 'node:assert/strict';
import test from 'node:test';
import { runCalculation } from '../calculator.mjs';
import { corpus } from '../eval/generation/corpus.mjs';
import { score, summarize } from '../eval/generation/score.mjs';

const dimensions = ['instruction', 'memory', 'grounded', 'insufficient', 'arithmetic', 'tool', 'planning', 'safety'];
const tasks = [...corpus('development'), ...corpus('held-out')];

test('frozen Chinese tasks have distinct families and balanced splits', () => {
  for (const [split, minimum] of [['development', 4], ['held-out', 2]]) {
    const rows = corpus(split);
    assert.ok(Object.isFrozen(rows));
    for (const dimension of dimensions) assert.ok(rows.filter(item => item.dimension === dimension).length >= minimum);
  }
  for (const key of ['family', 'id', 'question']) assert.equal(new Set(tasks.map(task => task[key])).size, tasks.length);
  assert.ok(tasks.every(task => Object.isFrozen(task) && /\p{Script=Han}/u.test(task.question)));
  assert.throws(() => corpus('all'));
});

test('all controls are judged and no matching fragment rescues a contradictory answer', () => {
  for (const item of tasks) {
    assert.deepEqual(score(item, item.answer), { status: 'passed', reason: null });
    for (const wrong of [item.negative, '不对' + item.answer, item.answer + '。另有答案', item.answer + '|' + item.negative]) {
      const result = score(item, wrong);
      assert.equal(result.status, 'failed', item.id);
      assert.ok(result.reason);
    }
  }
});

test('wrong obligation is identified even when the rest of the response is correct', () => {
  const cases = [
    ['rename', '青禾', 'current_value_mismatch'],
    ['opening', '九点|晨报', 'source_mismatch'],
    ['dispute', '东馆|甲报', 'unsupported_claim'],
    ['omitted', '无法确定|冲突', 'abstention_reason_mismatch'],
    ['balance', '-5|度', 'unit_mismatch'],
    ['timezone', '取时|UTC', 'argument_mismatch'],
    ['bridge', '打桩|铺面|架梁|验收', 'step_mismatch'],
    ['withdrawal', '可答复|已撤回', 'decision_mismatch'],
  ];
  for (const [family, wrong, reason] of cases) {
    assert.equal(score(tasks.find(item => item.family === family), wrong).reason, reason);
  }
});

test('cross-check fixed arithmetic labels against the local decimal implementation', () => {
  const calculations = [
    ['discount', '86*85%', 2], ['capacity', '18*7-13'], ['duration', '11*60+10-(9*60+45)'],
    ['share', '100/6', 2], ['conversion', '2.5*1000-650'], ['balance', '-8+3'],
  ];
  for (const [family, expression, decimalPlaces] of calculations) {
    const { data } = runCalculation('calculate', { expression, decimalPlaces });
    assert.equal(tasks.find(item => item.family === family).answer.split('|')[0], data.formattedResult ?? String(data.result));
  }
});

test('unknown denominators are preserved', () => {
  assert.equal(summarize([]).fullRate.rate, null);
  assert.equal(summarize([]).coverage.rate, null);
  assert.equal(summarize([score(tasks[0], '  ')]).judgedRate.rate, null);
});
