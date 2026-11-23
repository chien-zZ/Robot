import assert from 'node:assert/strict';
import test from 'node:test';
import { calculatorTools, runCalculation } from '../calculator.mjs';

test('calculator accurately handles signed decimal arithmetic, precedence and percentages', () => {
  for (const [expression, result] of [
    ['（.1＋.2）× 100 − 4 ÷ 2', '28'], ['-(20+5)% * 40', '-10'], ['100 / 5 / 2', '10'],
    ['0.3 / 0.1 - 3', '0'], ['-1 / -5', '0.2'], ['9007199254740993 + 2', '9007199254740995'],
  ]) assert.deepEqual(runCalculation('calculate', { expression }), { result, rounded: false });
});

test('money is rounded only once at the end, halfway away from zero', () => {
  for (const [expression, result] of [
    ['268 * 85% / 3', '75.93'], ['1.005', '1.01'], ['-1.005', '-1.01'], ['-.001', '0.00'],
  ]) assert.deepEqual(runCalculation('calculate', { expression, decimalPlaces: 2 }), { result, rounded: true });
  assert.deepEqual(runCalculation('calculate', { expression: '1/3' }), { result: '0.333333333333', rounded: true });
});

test('unrecognised expressions, malformed inputs and division by zero return errors', () => {
  for (const expression of ['1 / 0', '1 2', '', '()', '(1+2', '1;0', '1/1.2.3', '1e9', 'x'.repeat(257)]) {
    assert.ok(runCalculation('calculate', { expression }).error);
  }
  for (const args of [null, [], { expression: '1', extra: 1 }, { expression: '1', decimalPlaces: -1 }]) {
    assert.ok(runCalculation('calculate', args).error);
  }
});

test('calendar days span leap years, year boundaries and daylight-saving dates', () => {
  assert.deepEqual(runCalculation('add_days', { date: '2024-03-01', days: -1 }), { date: '2024-02-29', weekday: '星期四' });
  assert.deepEqual(runCalculation('add_days', { date: '2026-12-31', days: 1 }), { date: '2027-01-01', weekday: '星期五' });
  for (const [startDate, endDate, days] of [
    ['2024-03-09', '2024-03-11', 2], ['2024-03-01', '2024-02-28', -2], ['0001-01-01', '0001-01-01', 0],
  ]) assert.deepEqual(runCalculation('days_between', { startDate, endDate }), { days });
});

test('invalid calendar dates and invalid offsets are rejected', () => {
  for (const date of ['2023-02-29', '2024-04-31', '2025-13-01', '今天', '0000-01-01']) {
    assert.ok(runCalculation('add_days', { date, days: 0 }).error);
  }
  for (const days of ['1', .5, 1, Number.MAX_SAFE_INTEGER]) assert.ok(runCalculation('add_days', { date: '9999-12-31', days }).error);
  assert.deepEqual(calculatorTools.map(tool => tool.name), ['calculate', 'add_days', 'days_between']);
});
