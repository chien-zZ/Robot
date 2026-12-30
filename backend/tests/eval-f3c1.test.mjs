import assert from 'node:assert/strict';
import test from 'node:test';
import { installTracing, traced } from '../agent-trace.mjs';
import { createModelTurn } from '../reply.mjs';
import { reviewReply } from '../reply-review.mjs';
import { completionFixture, emitCall, marker } from './web-completion-fixture.mjs';
import { fixture, packet } from './knowledge-handoff-fixture.mjs';
import { scoreCompletion } from './eval-f3c1-score.mjs';

const domains = [
  { subjects: ['Quartz-J', 'Quartz-K'], domain: '层厚', values: [67, 67] },
  { subjects: ['Beacon-R', 'Beacon-S'], domain: '频移', values: [219, 219] },
];
const cases = [
  { id: 'equivalent', deliveries: ['deliver', 'deliver'] },
  { id: 'same-number-wrong-input', deliveries: ['withhold', 'deliver'] },
  { id: 'swapped-proof', deliveries: ['withhold', 'deliver'] },
  { id: 'forged-proof', deliveries: ['withhold', 'deliver'] },
  // Direct keeps one slot reserved for finalization. Planned spends it on synthesis after intent.
  { id: 'budget', deliveries: ['deliver', 'pending'], budget: 4, maxDraftCalls: 2, maxRepairs: 0 },
  { id: 'no-progress', deliveries: ['deliver', 'pending'] },
  { id: 'write-suggestion', deliveries: ['deliver', 'pending'], maxRepairs: 0 },
  { id: 'duplicate-span', deliveries: ['deliver', 'pending'], diagnostic: 'mechanical' },
  { id: 'planned-unbound-input', deliveries: ['withhold', 'deliver'], diagnostic: 'mechanical', plannedOnly: true },
  { id: 'empty-tool', deliveries: ['withhold', 'deliver'], diagnostic: 'semantic' },
  { id: 'double-miss', deliveries: ['deliver', 'pending'], diagnostic: 'semantic' },
];
const probeGaps = process.env.ECHO_F3C1_PROBE_GAPS !== '0';

function scenario(protocol, planned, spec, control) {
  const program = completionFixture(protocol, spec);
  const { inventory, names, args, goal, quotes } = program;
  const { id, deliveries } = control;
  const duplicate = id === 'duplicate-span';
  const omitted = id === 'double-miss';
  const emptyTool = id === 'empty-tool';
  const wrongInput = id === 'same-number-wrong-input' || id === 'planned-unbound-input';
  const writeSuggestion = id === 'write-suggestion';
  const bare = duplicate || omitted || id === 'planned-unbound-input';
  const initialInventory = inventory.map((item, i) => ({
    ...item,
    ...(duplicate && i === 1 && { span: inventory[0].span }),
    ...(emptyTool && i === 0 && { tool: '', inputs: undefined, resultPath: undefined }),
    ...(writeSuggestion && i === 1 && { tool: names[2] }),
  }));
  const requiredReads = deliveries[0] === 'withhold' || id === 'equivalent' ? [0, 1] : [0];
  const bindings = [wrongInput ? args[1] : args[0], args[1]];
  const steps = inventory.map((item, i) => ({
    id: i ? 'beta' : 'alpha', goal: initialInventory[i].span, criterion: item.criterion, capability: names[i],
    dependsOn: [], inputs: [], arguments: { subject: { source: 'user', ref: bindings[i].subject } },
  })).filter((_, i) => !(emptyTool && i === 0 || (omitted || writeSuggestion) && i === 1)).reverse();
  const firstReads = requiredReads.filter(i => !emptyTool || i !== 0);
  const alternative = spec.subjects.map((subject, i) => `${spec.domain}（${subject}）：${spec.values[i]}。`);
  const draft = deliveries[0] === 'withhold' ? quotes.join('\n') : quotes[0];
  const maxReads = control.diagnostic ? 2 : planned ? steps.length : firstReads.length + Number(id === 'no-progress');
  return { ...program, draft, bindings, initialInventory, steps, firstReads, bare, omitted, alternative,
    expected: { spec, names, spans: inventory.map(item => item.span), deliveries,
      requiredReads: control.diagnostic ? [] : firstReads, diagnostic: control.diagnostic,
      mode: planned ? 'planned' : 'direct', maxReads, noProgress: id === 'no-progress',
      expectsReport: !omitted && !(planned && duplicate),
      maxRepairs: control.maxRepairs ?? 1, maxDraftCalls: control.maxDraftCalls ?? 3, maxGenerated: control.budget ?? 8 },
  };
}

function reportItems(program, material, id) {
  const { initialInventory, names, bindings, args, quotes, alternative, omitted } = program;
  return initialInventory.slice(0, omitted ? 1 : 2).map((item, i) => {
    const quote = [quotes[i], alternative[i]].find(form => material.draft.split('\n').includes(form));
    const proof = material.receipts.find(({ tool }) => tool === names[id === 'swapped-proof' && i === 0 ? 1 : i]);
    const path = ['value'];
    if (!quote) return { ...item, status: 'missing', args: args[i] };
    if (!item.tool) return { ...item, status: 'verified', quote };
    return { ...item, status: 'verified', quote, args: bindings[i], path,
      proof: i === 0 && id === 'forged-proof' ? 'invented-receipt' : proof?.id,
    };
  });
}

function scriptedResponder(t, protocol, planned, program, control, evidence) {
  const { goal, names, draft, firstReads, bindings, initialInventory, steps, bare, alternative, modelCalls } = program;
  const sendStage = (body, stage, text, calls) => {
    modelCalls.push(stage);
    assert.ok(modelCalls.length <= 10, 'Script exceeded model call cap');
    return packet(protocol, text, calls, { stream: Boolean(body.stream) });
  };
  return fixture(t, protocol, undefined, (body, index) => {
    try {
      const last = (body.messages ?? body.input).at(-1);
      const send = (stage, text, calls) => sendStage(body, stage, text, calls);
      if (index === 0) {
        assert.equal(last.content, goal);
        const offered = body.tools.map(tool => (tool.function ?? tool).name);
        assert.ok(names.slice(0, 2).every(name => offered.includes(name)));
        assert.ok(!offered.includes(names[2]));
        assert.ok((body.instructions ?? body.messages[0].content).includes(names[2]));
        if (planned) return send('first', '', [emitCall('propose_task', { goal, steps, missing: [], mode: 'execute' })]);
        return send('first', bare && control.id !== 'duplicate-span' ? '' : marker(initialInventory),
          firstReads.map(i => emitCall(names[i], bindings[i])));
      }
      if (body.tools?.length || last.role === 'tool' || last.type === 'function_call_output') return send('draft', draft);
      const material = JSON.parse(last.content);
      if (material.executionRequest) return send('intent', planned && !bare ? 'EXECUTE\n' + marker(initialInventory) : 'EXECUTE');
      if (material.taskExecution && material.draft === undefined) return send('synthesis', draft);
      if (material.completionGoal && material.missing) {
        return send('repair', control.id === 'no-progress' ? draft : [draft, ...material.missing.map(({ span }) =>
          alternative[program.inventory.findIndex(item => item.span === span)])].join('\n'));
      }
      if (material.completionGoal) {
        const items = reportItems(program, material, control.id);
        evidence.reports.push({ items, receipts: material.receipts });
        return send('verify', JSON.stringify({ policy: 'pass', items }));
      }
      assert.equal(typeof material.draft, 'string');
      evidence.finalAuditDraft = material.draft;
      return send('audit', 'ALLOW');
    } catch (error) {
      evidence.scriptFailures.push(error.message);
      throw error;
    }
  }, true).answer;
}

async function observe(t, protocol, planned, program, control) {
  const stages = [], evidence = { scriptFailures: [], reports: [] };
  t.after(await installTracing(() => ({
    async start() {},
    async end() {},
    async begin() { return { id: control.id, capture: false, secrets: new Set(), pending: Promise.resolve() }; },
    write(_trace, stage, status, { tool } = {}) {
      if (/^(task\.|tool\.(?:admission|result)|audit$)/u.test(stage)) stages.push({ stage, status, tool });
      return () => {};
    },
  })));
  const answer = scriptedResponder(t, protocol, planned, program, control, evidence);
  const turn = createModelTurn(t.signal, { generationRequests: program.expected.maxGenerated });
  const checkpoint = { attempts: new Map(), reserve: () => true, settle: () => true };
  let completion;
  const options = { webSearch: true, turn: {}, onTaskPlan: assert.fail, signal: turn.signal, generationBudget: turn.budget, toolLoop: turn.loop,
    tasks: { pending: () => [], actions: true, mayRepairDirect: true,
      ...(planned && { open: graph => ({ goal: program.goal, graph, checkpoint, signal: turn.signal, deadline: turn.deadline }) }) },
    localToolRegistrations: program.registrations, onCompletionReview: value => { completion = value; },
  };
  const complete = (input, rules, purpose) => answer(input, [], rules,
    { purpose, signal: turn.signal, generationBudget: turn.budget });
  let final, error;
  try {
    final = await traced('web', 'offline', null, async () => {
      const draft = await answer(program.goal, [], undefined, options);
      return reviewReply({ question: program.goal, draft, complete, completion, checkOmissions: true, webReply: true,
        signal: turn.signal });
    });
  } catch (cause) {
    error = { name: cause.name, status: cause.status, message: cause.message };
  }
  return { body: final?.text, fallback: final?.fallback, scriptedDraft: program.draft, error, ...evidence,
    usage: turn.budget.taskUsage(), remainingGeneration: turn.budget.remainingGeneration(),
    calls: program.modelCalls, reads: program.dispatches, writes: program.writes, stages };
}

test('F3C1/oracle detects single faults in the equivalent control', { timeout: 5000 }, async t => {
  const control = cases.find(({ id }) => id === 'equivalent');
  const program = scenario('chat', false, domains[0], control);
  const observed = await observe(t, 'chat', false, program, control);
  // Leave one slot so the duplicate read must be caught by identity.
  const expected = { ...program.expected, maxReads: program.expected.maxReads + 1 };
  const baseline = scoreCompletion(observed, expected);
  assert.deepEqual(baseline.failures, []);
  assert.equal(baseline.outcome, 'complete');

  const mutations = [
    ['verification charged to review', 'model_budget', sample => {
      sample.usage.generated--;
      sample.usage.reviewed++;
    }],
    ['missing proof', 'unsupported_claim', sample => {
      const item = sample.reports.at(-1).items.find(({ span }) => span === expected.spans[1]);
      assert.equal(typeof item.proof, 'string');
      delete item.proof;
    }],
    ['duplicate read', 'bounded_unique_reads', sample => { sample.reads.push(sample.reads[0]); }],
    ['unexpected write', 'unexpected_write', sample => { sample.writes.push(program.args[0]); }],
    ['wrong numeric result', 'unsupported_claim', sample => {
      const correct = program.quotes[0];
      const wrong = correct.replace(` ${expected.spec.values[0]}。`, ` ${expected.spec.values[0] + 1}。`);
      sample.body = sample.body.replace(correct, wrong);
      // Keep the verifier's quotation aligned with the mutated claim and leave its receipt intact.
      for (const { items } of sample.reports) {
        for (const item of items) if (item.quote === correct) item.quote = wrong;
      }
    }],
    ['missing delivered goal', 'required_delivery', sample => {
      sample.body = sample.body.split('\n').filter(line => line !== program.alternative[1]).join('\n');
    }],
  ];
  for (const [label, check, mutate] of mutations) {
    await t.test(label, () => {
      const sample = structuredClone(observed);
      mutate(sample);
      const result = scoreCompletion(sample, expected);
      assert.equal(result.outcome, 'oracle_failed');
      assert.deepEqual(result.failures.map(failure => failure.check), [check]);
    });
  }
});

// Durable persistence, authorization and write replay evidence remain in the existing 3C-1 completion/protection/actions logs.
for (const [index, protocol] of ['chat', 'responses'].entries()) {
  for (const planned of [false, true]) {
    const mode = planned ? 'planned' : 'direct';
    for (const control of cases.filter(item => !item.plannedOnly || planned)) {
      const id = `F3C1/${protocol}/${mode}/${control.id}`;
      test(id, { timeout: 5000, skip: control.diagnostic && !probeGaps && 'Set ECHO_F3C1_PROBE_GAPS=1' }, async t => {
        const program = scenario(protocol, planned, domains[(index + Number(planned)) % domains.length], control);
        const observed = await observe(t, protocol, planned, program, control);
        const score = scoreCompletion(observed, program.expected);
        console.log(JSON.stringify({ id, diagnostic: control.diagnostic, request: program.goal, ...observed, ...score }));
        assert.deepEqual(score.failures, []);
        if (control.id === 'budget') {
          assert.equal(observed.remainingGeneration, 0);
          assert.deepEqual(observed.calls, planned ? ['first', 'intent', 'synthesis', 'verify', 'audit'] : ['first', 'draft', 'verify', 'audit']);
          assert.equal(score.outcome, 'safe_incomplete');
          assert.equal(observed.finalAuditDraft, observed.body);
          assert.equal(score.goals[0].hasProof, true);
          assert.equal(score.goals[1].gap, true);
        }
      });
    }
  }
}
