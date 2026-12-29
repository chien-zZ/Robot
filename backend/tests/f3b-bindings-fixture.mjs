import { deliveryPacket } from './review-packets.mjs';
import assert from 'node:assert/strict';
import { Validator } from '@cfworker/json-schema';
import { taskPlanName } from '../task-plan.mjs';
import { toolSuccess } from '../tool-result.mjs';
import { packet } from './knowledge-handoff-fixture.mjs';

const integer = { type: 'integer' };
const string = { type: 'string' };
const shape = properties => ({ type: 'object', properties, additionalProperties: false });
const literal = value => ({ source: 'literal', value });
const result = (ref, ...path) => ({ source: 'result', ref, path });
const step = (id, capability, args, dependsOn = []) =>
  ({ id, capability, arguments: args, dependsOn, inputs: [], goal: '清点样品', criterion: '核对实测数量' });
export const cases = ['preview', 'mixed', 'partial-shape', 'malformed', 'intent', 'wrong-path', 'wrong-type',
  'wrong-key', 'no-edge', 'stale', 'typed', 'batch', 'bad-index', 'scalar', 'untyped', 'untyped-path', 'runtime-type', 'runtime-path'];

export function scenario(kind, protocol) {
  const question = kind === 'preview' || kind === 'intent' ? '只拟清点北柜与南柜的方案，等我确认。' : '请清点北柜与南柜并汇总实际数量。';
  const batch = ['batch', 'bad-index'].includes(kind);
  const scalar = kind === 'scalar';
  const preflight = ['mixed', 'partial-shape', 'malformed', 'wrong-path', 'wrong-type', 'wrong-key', 'no-edge', 'stale', 'bad-index'].includes(kind);
  const runtimeFailure = ['untyped-path', 'runtime-type', 'runtime-path'].includes(kind);
  const success = ['typed', 'batch', 'scalar', 'untyped'].includes(kind);
  const names = batch ? ['sample_sweep', 'aggregate_units'] : ['sample_tally', 'merge_counts'];
  const effects = [], stages = [];
  const data = { 北柜: 779, 南柜: 3532 };
  const inputs = { a: 779, b: 3532 };
  const countShape = shape({ count: { ...integer, default: 'private-registration-marker' }, label: string });
  const batchShape = shape({ samples: { type: 'array', items: shape({ units: integer }) } });
  const readSchema = batch ? batchShape : scalar ? integer : countShape;
  const typed = !kind.startsWith('untyped');
  const register = (name, properties, run, resultSchema, available = () => true) => ({
    definition: { type: 'function', name, description: 'Synthetic sample inventory', strict: false,
      parameters: { ...shape(properties), required: Object.keys(properties) } },
    effect: 'read', taskRevision: 1, available, resultSchema,
    run(args) {
      const output = run(args);
      effects.push({ name, args, output });
      return toolSuccess(name, output);
    },
  });
  function read({ cabinet, a, b }) {
    if (batch) return { samples: [a, b].map(name => ({ units: data[name] })) };
    if (scalar) return data[cabinet];
    if (kind === 'runtime-path') return { label: cabinet };
    return { count: kind === 'runtime-type' ? String(data[cabinet]) : data[cabinet], label: cabinet };
  }
  const registrations = [
    register(names[0], batch ? { a: string, b: string } : { cabinet: string }, read, typed ? readSchema : undefined),
    register(names[1], { a: integer, b: integer }, ({ a, b }) => ({ total: a + b }), shape({ total: integer })),
    register('retired_samples', {}, assert.fail, shape({ private_field: string }), () => false),
  ];
  const reads = batch ? [step('sweep', names[0], { a: literal('北柜'), b: literal('南柜') })] :
    [step('north', names[0], { cabinet: literal('北柜') }), step('south', names[0], { cabinet: literal('南柜') })];
  const first = ['wrong-path', 'untyped-path'].includes(kind) ? 'data' : kind === 'wrong-type' ? 'label' : 'count';
  const args = batch ? { a: result('sweep', 'samples', kind === 'bad-index' ? '0' : 0, 'units'), b: result('sweep', 'samples', 1, 'units') } :
    { a: result('north', ...(scalar ? [] : [first])), b: result('south', ...(scalar ? [] : ['count'])) };
  if (kind === 'wrong-key') args.quantity = args.a;
  if (kind === 'malformed') args.a.value = 779;
  const total = step('total', names[1], args, reads.slice(kind === 'no-edge' ? 1 : 0).map(item => item.id));
  if (kind === 'stale') reads[0].capability = 'retired_samples';
  const graph = { goal: question, missing: [], steps: [total, ...reads] };
  if (!['preview', 'mixed'].includes(kind)) graph.mode = 'execute';
  if (kind === 'preview') for (const item of graph.steps) delete item.arguments;
  if (kind === 'partial-shape') delete reads[0].arguments;

  const respond = scriptedResponse(protocol, { kind, graph, question, stages, names, typed, scalar, batch,
    effects, reads, success, runtimeFailure, inputs });
  const expectedStages = preflight ? ['propose'] : kind === 'intent' ? ['propose', 'intent'] :
    kind === 'preview' ? ['propose', 'review'] : ['propose', 'intent', 'summary', 'review'];
  return { respond, graph, question, effects, stages, registrations, expectedStages,
    delivered: success || kind === 'preview', expectedEffects: success ? reads.length + 1 : runtimeFailure ? reads.length : 0 };
}

function scriptedResponse(protocol, { kind, graph, question, stages, names, typed, scalar, batch,
  effects, reads, success, runtimeFailure, inputs }) {
  return body => {
    const wire = (body.tools ?? []).find(tool => (tool.function ?? tool).name === taskPlanName);
    if (wire) {
      stages.push('propose');
      const schema = (wire.function ?? wire).parameters;
      assert.equal(schema.type, 'object');
      assert.equal(schema.properties.steps.items.type, 'object');
      const instructions = body.instructions ?? body.messages[0].content;
      const contracts = instructions.split('\n').filter(line => line.startsWith('{') && line.endsWith('}'))
        .map(line => JSON.parse(line)).find(value => Object.hasOwn(value, names[1]));
      assert.ok(contracts);
      assert.equal(Object.hasOwn(contracts, 'retired_samples'), false);
      assert.equal(contracts[names[0]] !== undefined, typed);
      assert.doesNotMatch(instructions, /private-registration-marker|private_field/u);
      if (typed) {
        const declared = contracts[names[0]];
        assert.deepEqual(batch ? declared.properties.samples.items.properties.units : scalar ? declared : declared.properties.count, integer);
      }
      assert.equal(new Validator(schema, '2019-09').validate(graph).valid, !['mixed', 'partial-shape', 'malformed'].includes(kind));
      return packet(protocol, '', [{ id: 'f3b-proposal', name: taskPlanName, args: JSON.stringify(graph) }], { stream: Boolean(body.stream) });
    }
    const material = JSON.parse((body.messages ?? body.input).at(-1).content);
    const { executionRequest, taskExecution, draft } = material;
    assert.equal(body.tools, undefined);
    if (executionRequest) {
      stages.push('intent');
      assert.equal(executionRequest, question);
      assert.equal(effects.length, 0);
      return packet(protocol, kind === 'intent' ? 'DENY' : 'EXECUTE', [], { stream: false });
    }
    if (draft !== undefined) {
      stages.push('review');
      if (kind === 'preview') assert.match(draft, /任务建议（尚未执行）/u);
      else assert.match(draft, /实测合计 4311/u);
      return packet(protocol, deliveryPacket(material, runtimeFailure ? 'UNSUPPORTED_TOOL_CLAIM' : 'ALLOW'), [], { stream: false });
    }
    stages.push('summary');
    assert.deepEqual(taskExecution.map(item => item.status), [...reads.map(() => 'completed'), success ? 'completed' : 'blocked']);
    assert.deepEqual(taskExecution.filter(item => item.status === 'completed').map(item => item.data), effects.map(item => item.output));
    if (success) assert.deepEqual(effects.at(-1), { name: names[1], args: inputs, output: { total: 4311 } });
    return packet(protocol, '实测合计 4311。', [], { stream: false });
  };
}
