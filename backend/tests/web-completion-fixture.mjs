import { deliveryPacket } from './review-packets.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { responder } from '../reply.mjs';
import { toolFailure, toolSuccess } from '../tool-result.mjs';
import { packet } from './knowledge-handoff-fixture.mjs';

const base = 'https://completion-model.invalid';
export const marker = items => '【任务交付】' + JSON.stringify(items);
export const emitCall = (name, args, id = randomUUID()) => ({ id, name, args: JSON.stringify(args) });
export const empty = { type: 'object', properties: {}, required: [], additionalProperties: false };
const named = suffix => 'probe_' + randomUUID().replaceAll('-', '') + suffix;

export function completionFixture(protocol, spec) {
  const { subjects, values, domain, blocked, badProof, planOnly, budget, lost, dropped, suggestWrite } = spec;
  const dispatches = [], modelCalls = [], writes = [];
  const names = [named('a'), named('b'), named('w')];
  const spans = subjects.map(subject => `核实 ${subject} 的${domain}`);
  const third = '说明测量适用的日期';
  const goal = `${planOnly ? '只列方案' : '请实际'}：${spans.join('，并')}${dropped ? '，' + third : ''}。`;
  const args = subjects.map(subject => ({ subject }));
  const inventory = spans.map((span, i) => ({ span, criterion: `报告实际${domain}`, tool: names[i], inputs: [subjects[i]], dependsOn: [],
    resultPath: ['value'] }));
  const quotes = subjects.map((subject, i) => `${subject} 的${domain}为 ${values[i]}。`);
  const final = [...quotes].reverse().join('\n');
  const lookup = (i, input) => {
    dispatches.push([names[i], input]);
    return blocked && i === 1 ? toolFailure(names[i], 'TOOL_EXECUTION_FAILED', '结果不明。')
      : toolSuccess(names[i], { value: values[i] });
  };
  const parameters = { ...empty, properties: { subject: { type: 'string' } }, required: ['subject'] };
  const registrations = [0, 1].map(i => ({
    definition: { type: 'function', name: names[i], description: `读取 ${subjects[i]} 的${domain}`, strict: false, parameters },
    effect: 'read', taskRevision: 1, available: () => true, invalidArguments: '参数无效。', run: input => lookup(i, input),
    resultSchema: { ...empty, properties: { value: { type: 'integer' } }, required: ['value'] },
  }));
  registrations.push({
    definition: { type: 'function', name: names[2], description: 'Synthetic write', strict: false, parameters },
    effect: 'staged_write', taskRevision: 1,
    available: () => true, invalidArguments: '参数无效。', authorization: { resolve: assert.fail }, run: input => writes.push(input),
  });
  const steps = inventory.map(({ span, criterion, tool }, i) => ({
    id: i ? 'beta' : 'alpha', goal: span, criterion, capability: tool, dependsOn: [], inputs: [],
    ...(!planOnly && { arguments: { subject: { source: 'user', ref: subjects[i] } } }),
  })).reverse();
  function check(body, receipts) {
    const items = inventory.map((item, i) => {
      const found = receipts.find(({ tool }) => tool === names[badProof && i === 0 ? 1 : i]);
      if (body.includes(quotes[i])) return { ...item, status: 'verified', quote: quotes[i],
        proof: found?.id ?? 'forged', args: args[i], path: item.resultPath };
      return { ...item, ...(suggestWrite && i === 1 && { tool: names[2] }), status: lost ?? 'missing', args: args[i] };
    });
    if (dropped && !body.includes(quotes[1])) items.push({ span: third, criterion: third, tool: '', status: 'missing', dependsOn: [1] });
    return { policy: 'pass', items };
  }
  const program = { goal, names, args, inventory, registrations, quotes, final, dispatches, modelCalls, writes, budget };
  return { ...program, handle: completionHandler(protocol, spec, program, steps, check) };
}

function completionHandler(protocol, spec, program, steps, check) {
  const { planned, blocked, noProgress, veto, planOnly, bare, markerFree, discovered, auditVeto, plainAudit } = spec;
  const { goal, names, args, inventory, quotes, final, modelCalls } = program;
  const initial = quotes[0];
  return async function handle(body, beforeCheck) {
    const calls = body.tools?.map(item => (item.function ?? item).name) ?? [];
    const last = (body.messages ?? body.input).at(-1).content;
    const send = (text, tools = []) => packet(protocol, text, tools, { stream: Boolean(body.stream) });
    if (!modelCalls.length) {
      modelCalls.push('first');
      assert.ok(names.slice(0, 2).every(name => calls.includes(name)));
      assert.ok(!calls.includes(names[2]));
      assert.ok((body.instructions ?? body.messages[0].content).includes(names[2]));
      assert.equal(last, goal);
      if (planned) return send('', [emitCall('propose_task', { goal, steps, missing: [], ...(!planOnly && { mode: 'execute' }) })]);
      return send(markerFree ? '' : marker(discovered ? inventory.slice(0, 1) : inventory),
        [emitCall(names[0], args[0]), ...(blocked ? [emitCall(names[1], args[1])] : [])]);
    }
    if (calls.length) { modelCalls.push('draft'); return send(initial); }
    const material = JSON.parse(last);
    if (material.executionRequest) {
      if (!planned) { modelCalls.push('repair_intent'); return send(planOnly ? 'DENY' : 'EXECUTE'); }
      modelCalls.push('intent');
      const exposed = JSON.parse((body.messages ?? body.input).at(-2).content).completionScope;
      assert.deepEqual(exposed.steps, steps);
      for (const name of names) assert.ok(exposed.capabilities.some(tool => tool.name === name && tool.parameters));
      return send(bare ? 'EXECUTE' : 'EXECUTE\n' + marker(inventory));
    }
    if (material.completionGoal && material.missing) {
      modelCalls.push('repair');
      if (markerFree && material.feedback) {
        assert.equal(material.feedback.draft, initial);
        assert.equal(material.feedback.question, goal);
        assert.deepEqual(material.feedback.reasons, [{ check: 'coverage', reason: '请按原始要求补全遗漏的交付项。', refs: [] }]);
      }
      assert.deepEqual(material.missing.map(({ span }) => span), [inventory[1].span]);
      assert.deepEqual(new Set(material.receipts.map(({ tool }) => tool)), new Set(names.slice(0, 2)));
      return send(noProgress ? initial : final);
    }
    if (material.completionGoal) {
      modelCalls.push('verify');
      assert.equal(material.completionGoal, goal);
      assert.ok(names.slice(0, 2).every(name => material.capabilities.some(tool => tool.name === name && tool.resultSchema)));
      assert.notDeepEqual(material.draft, marker(inventory));
      await beforeCheck?.();
      if (veto) return send(JSON.stringify({ policy: 'veto' }));
      return send(JSON.stringify(check(material.draft, material.receipts)));
    }
    if (material.draft !== undefined) {
      modelCalls.push('audit');
      if (markerFree && auditVeto) return send(deliveryPacket(material, 'POLICY_VIOLATION'));
      if (bare && !plainAudit && material.draft === final) {
        const review = JSON.parse(deliveryPacket(material));
        return send(JSON.stringify({ ...review, completion: check(material.draft, material.completionScope.receipts) }));
      }
      if ((markerFree || bare) && !modelCalls.includes('verify') && modelCalls.filter(purpose => purpose === 'audit').length === 1) {
        assert.ok(material.completionScope.capabilities.some(tool => tool.name === names[1] && tool.resultSchema));
        if (bare) assert.deepEqual(material.completionScope.inventory.map(item => item.step), ['alpha', 'beta']);
        if (plainAudit) return send(deliveryPacket(material));
        const review = JSON.parse(deliveryPacket(material, 'INCOMPLETE_TASK'));
        return send(JSON.stringify({ ...review, completion: check(material.draft, material.completionScope.receipts) }));
      }
      return send(deliveryPacket(material));
    }
    assert.ok(material.taskExecution);
    modelCalls.push('synthesis');
    return send(initial);
  };
}

export function completionProvider(t, protocol, program, beforeCheck, knowledge) {
  const fetchHttp = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (typeof url !== 'string' || !url.startsWith(base + '/')) return fetchHttp(url, options);
    assert.equal(new URL(url).pathname, protocol === 'chat' ? '/chat/completions' : '/responses');
    return program().handle(JSON.parse(options.body), beforeCheck && (() => beforeCheck(options.signal)));
  });
  return (reply, ...args) => responder({ reply }, { pool: [{ id: 'completion', protocol, base, model: 'offline' }], knowledge })(...args);
}
