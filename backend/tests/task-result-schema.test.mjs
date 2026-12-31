import assert from 'node:assert/strict';
import test from 'node:test';
import { agentPolicy } from '../agent-policy.mjs';
import { turnTools } from '../assistant-tools.mjs';
import { validMcpArguments } from '../mcp-catalog.mjs';
import { bindTaskArguments } from '../task-bindings.mjs';
import { validateTaskPlan } from '../task-plan.mjs';
import { copyResultSchema, maxResultIndex } from '../task-result-schema.mjs';
import { toolSuccess } from '../tool-result.mjs';

const integer = { type: 'integer' }, string = { type: 'string' };
const object = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const array = (items, bounds = {}) => ({ type: 'array', items, ...bounds });
const count = object({ count: integer }, ['count']);
const quantity = object({ quantity: integer }, ['quantity']);
const binding = path => ({ source: 'result', ref: 'read', path });
const step = (id, args, dependsOn = []) => ({ id, goal: id, capability: id, dependsOn, inputs: [], criterion: '依据回执', arguments: args });
const rejectedResult = rule => ({ reason: 'bindings', diagnostic: { rule, stepIndex: 1, argumentIndex: 0 } });

function mcpTarget(contract) {
  const parameters = object({ sample: contract }, ['sample']);
  return { external: true, effect: 'read', definition: { parameters }, validate: (args, { partial } = {}) =>
    validMcpArguments(partial ? { ...parameters, required: [] } : parameters, args) };
}

function check(source, target, path = []) {
  const read = { effect: 'read', definition: { parameters: object({}) }, validate: () => true, resultSchema: copyResultSchema(source) };
  const offers = new Map([['read', read], ['use', mcpTarget(target)]]);
  const graph = { goal: '核对样本', mode: 'execute', missing: [], steps: [step('read', {}), step('use', { sample: binding(path) }, ['read'])] };
  return validateTaskPlan(JSON.stringify(graph), { offers, policy: agentPolicy() });
}

test('plan admission compares required nested MCP object and array contracts before execution', () => {
  const samples = item => object({ samples: array(item, { minItems: 1 }) }, ['samples']);
  for (const [source, target, path = []] of [
    [count, quantity], [count, object({ count: string }, ['count'])], [count, object({})],
    [samples(count), samples(quantity)], [samples(count), samples(object({ count: string }, ['count']))],
    [array(count, { minItems: 2 }), array(count, { maxItems: 1 })],
  ]) assert.deepEqual(check(source, target, path), rejectedResult('result_type'));
  assert.deepEqual(check(array(count, { maxItems: 1 }), integer, [1, 'count']), rejectedResult('result_path'));
  assert.deepEqual(check(array(count), integer, [maxResultIndex + 1, 'count']), rejectedResult('result_path'));
  for (const [source, target, path = []] of [
    [count, count], [samples(count), samples(count)], [array(count, { maxItems: 1 }), integer, [0, 'count']],
    [array(count), array(quantity)], [object({ count: integer }), object({})],
  ]) assert.equal(check(source, target, path).execution.length, 2);
});

function bound(source, data, path) {
  const outcomes = new Map([['read', { result: toolSuccess('read', data), resultSchema: copyResultSchema(source) }]]);
  return bindTaskArguments({ sample: binding(path) }, outcomes);
}

test('built-in result declarations reject a closed empty MCP target and admit matching inputs', async () => {
  const tools = turnTools('核对实测数据', { now: () => Date.UTC(2026, 11, 23) });
  const calculation = object({ expression: string, result: { type: 'number' }, rounded: { type: 'boolean' }, formattedResult: string },
    ['expression', 'result', 'rounded']);
  for (const [name, args, target, formatted = false] of [
    ['get_current_time', {}, object({ timeZone: string, dateTime: string }, ['timeZone', 'dateTime'])],
    ['add_days', { date: '2026-12-23', days: 2 }, object({ date: string, weekday: string }, ['date', 'weekday'])],
    ['days_between', { startDate: '2026-12-23', endDate: '2026-12-25' }, object({ days: integer }, ['days'])],
    ['calculate', { expression: '779 + 3532' }, calculation],
    ['calculate', { expression: '1 / 2', decimalPlaces: 2 }, calculation, true],
  ]) {
    const { resultSchema } = tools.offer(name);
    assert.deepEqual(resultSchema.required, [...target.required].sort(), name);
    assert.deepEqual(check(resultSchema, object({})), rejectedResult('result_type'), name);
    assert.equal(check(resultSchema, target).execution.length, 2, name);
    const actual = await tools.execute(name, args);
    assert.equal(actual.ok, true, name);
    assert.equal(Object.hasOwn(actual.data, 'formattedResult'), formatted, name);
    assert.equal(mcpTarget(target).validate(bound(resultSchema, actual.data, [])), true, name);
  }
});

test('binding diagnostics locate arguments without echoing names, values or refs', () => {
  const offers = new Map([['use', mcpTarget(string)]]);
  const valid = { sample: { source: 'literal', value: 'private-literal' } };
  for (const [args, rule, argumentIndex] of [
    [null, 'arguments_malformed'],
    [{}, 'argument_required'],
    [{ ...valid, privateName: valid.sample }, 'argument_unknown', 1],
    [{ sample: { source: 'private-source' } }, 'binding_malformed', 0],
    [{ sample: { source: 'user', ref: 'private-ref' } }, 'user_unmatched', 0],
    [{ sample: binding([]) }, 'result_not_dependency', 0],
    [{ sample: { source: 'missing', ref: 'private-missing' } }, 'missing_unknown', 0],
    [{ sample: { source: 'literal', value: 42 } }, 'arguments_invalid'],
  ]) {
    const graph = { goal: '核对样本', mode: 'execute', missing: [], steps: [step('use', args)] };
    const diagnostic = { rule, stepIndex: 0 };
    if (argumentIndex !== undefined) diagnostic.argumentIndex = argumentIndex;
    assert.deepEqual(validateTaskPlan(JSON.stringify(graph), { offers, policy: agentPolicy() }), { reason: 'bindings', diagnostic });
  }
});

test('malformed identifiers are distinct from well-formed but unresolved references and bindings', () => {
  const offers = new Map([['use', mcpTarget(string)]]);
  for (const source of ['result', 'missing']) {
    const unresolved = source === 'result' ? 'result_not_dependency' : 'missing_unknown';
    for (const ref of [null, 42, ['read'], {}, '', 'A', '1read', 'a b', 'a'.repeat(33), 'a'.repeat(32)]) {
      const input = { source, ref };
      const sample = source === 'result' ? { ...input, path: [] } : input;
      const item = step('use', { sample });
      const graph = { goal: '核对样本', mode: 'execute', missing: [], steps: [item] };
      const validate = () => validateTaskPlan(JSON.stringify(graph), { offers, policy: agentPolicy() });
      const validId = ref === 'a'.repeat(32);
      assert.deepEqual(validate(), { reason: 'bindings',
        diagnostic: { rule: validId ? unresolved : 'binding_malformed', stepIndex: 0, argumentIndex: 0 } });
      item.inputs.push(input);
      assert.deepEqual(validate(), { reason: 'references',
        diagnostic: { rule: validId ? unresolved : 'input_malformed', stepIndex: 0, inputIndex: 0 } });
    }
  }
});

test('an argument alone accounts for a missing fact when its tool can validate it', () => {
  const args = { sample: { source: 'missing', ref: 'sample-id' } };
  const graph = { goal: '核对样本', mode: 'execute', missing: [{ id: 'sample-id', label: '样本编号' }], steps: [step('use', args)] };
  const checkOffer = offer => validateTaskPlan(JSON.stringify(graph), { offers: new Map([['use', offer]]), policy: agentPolicy() });
  assert.deepEqual(checkOffer({ effect: 'read' }), { reason: 'bindings', diagnostic: { rule: 'binding_schema', stepIndex: 0 } });
  assert.deepEqual(checkOffer(mcpTarget(string)).plan.missing, graph.missing);
});

test('binding checks actual containers, array bounds and selected data before MCP input validation', () => {
  const rows = array(count, { maxItems: 1 });
  const good = [{ count: 779 }];
  assert.deepEqual(bound(rows, good, [0, 'count']), { sample: 779 });
  assert.deepEqual(bound(rows, good, []), { sample: good });
  for (const data of [{ 0: { count: 779 } }, [{ count: '779' }], [{ count: 779 }, { count: 3532 }], [{}], []]) {
    assert.equal(bound(rows, data, [0, 'count']), undefined);
  }
  assert.equal(bound(count, Object.assign(Object.create({}), { count: 779 }), ['count']), undefined);
  assert.equal(bound(count, {}, []), undefined);
  assert.equal(mcpTarget(array(quantity)).validate(bound(array(count), [], [])), true);
  assert.equal(mcpTarget(array(quantity)).validate(bound(array(count), good, [])), false);
});
