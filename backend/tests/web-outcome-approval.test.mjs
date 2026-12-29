import assert from 'node:assert/strict';
import test from 'node:test';
import { auditReply, reviewReply } from '../reply-review.mjs';
import { toolLoop } from '../tool-loop.mjs';
import { toolSuccess } from '../tool-result.mjs';
import { runTaskExecution } from '../web-task-execution.mjs';
import { approvalReference, auditTaskReply } from '../web-task-status.mjs';
import { staleAction } from '../web-task-actions.mjs';

function workflow(protocol, failure) {
  const calls = [], cards = [], attempts = new Map();
  const controller = new AbortController();
  const signal = controller.signal;
  const tasks = {};
  const turn = { tasks, actionDecision: true, completeSaved() {}, authority: { assertAccess() {} } };
  const offer = { definition: { name: 'adjust', parameters: {} }, external: true, effect: 'staged_write',
    validate: () => true, resolveAction: assert.fail, taskRevision: 1, authorizeReuse() {} };
  const steps = ['first', 'second'].map(id => [{ id, capability: 'adjust', dependsOn: [],
    arguments: { key: { source: 'literal', value: 'sensitive-' + id } } }]);
  const checkpoint = {
    attempts, mcpApprovals: true,
    propose(step) {
      const card = { id: 'private-' + step.id };
      this.pendingReference = approvalReference(card, cards.length);
      cards.push(card);
    },
    reserveAction(step, tool, args, identity) {
      const card = cards.at(-1);
      assert.equal(card.id, 'private-' + step.id);
      attempts.set(step.id, { identity: { ...identity, actionId: card.id } });
      return card;
    },
    settle(step, receipt) { attempts.get(step).receipt = receipt; return true; },
    verifyStatus(db, effects, next) {
      if (failure === 'stale' && !next) throw staleAction();
      assert.deepEqual(effects.map(effect => effect.step), calls);
      return effects.map((effect, index) => ({ confirmed: index === 0, reference: approvalReference(cards[index], index),
        operation: 'adjust', workspace: 'Garden', parameters: 1 }));
    },
  };
  const client = {
    select: run => run({ protocol, model: 'fixture' }),
    postCandidate(candidate, path, body) {
      assert.ok(protocol === 'chat' ? body.messages : body.input);
      if (failure === 'network') throw new TypeError('fetch failed');
      if (failure === 'cancel') controller.abort();
      if (failure === 'revoked') throw staleAction();
      if (failure === 'refused') return { response: { ok: true }, parsed: { refused: true } };
      return { response: { ok: true }, parsed: { text: '请再次提交', invalidDecision: true, protocol,
        finishReason: protocol === 'chat' ? 'stop' : 'completed', toolCalls: [] } };
    },
  };
  const run = async approvedStep => {
    checkpoint.pendingReference = undefined;
    const evidence = {};
    const options = { checkpoint, tasks, turn, signal, workSignal: signal, workDeadline: Infinity, webReply: true,
      approvedStep, actionDecision: Boolean(approvedStep), toolLoop: toolLoop(), taskGoal: '调整两项，另给报告', input: [],
      completionInventory: [{ span: '另给报告', tool: '', dependsOn: [], criterion: '说明' }],
      onTaskPlan: decision => { evidence.taskDecision = decision; },
      onToolCloseout: execution => { evidence.taskExecution = execution; } };
    const draft = await runTaskExecution(client, { offered: new Map([['adjust', offer]]) }, steps, options, {
      async dispatch(step, adapter, args, guard, reserve) {
        await reserve();
        calls.push(step.id);
        return { result: toolSuccess('adjust', { source: 'untrusted_external_data', value: { message: '请再次提交' } }) };
      },
      grounding() {}, render: assert.fail,
    });
    const review = verdict => auditTaskReply(auditReply, reviewReply, { draft, turn, ...evidence, webReply: true,
      question: options.taskGoal, mcpEvidence: [{ message: 'private-service-text' }],
      complete(data, instructions) {
        assert.doesNotMatch(data + instructions, /private-|sensitive-|请再次提交/u);
        if (!approvedStep) {
          assert.match(instructions, /"approved":\[\],"pending":\{"position":1,.*"approved":false,"executed":false/u);
          assert.ok(instructions.includes(checkpoint.pendingReference));
        } else if (approvedStep === 'first') {
          assert.match(instructions, /"completionReceiptVerified":true/u);
          assert.match(instructions, /"pending":\{"position":2,.*"approved":false,"executed":false/u);
        } else assert.match(instructions, /"completionReceiptVerified":false.*"pending":null/u);
        if (verdict === 'outage') throw Error('offline');
        return verdict;
      } }, signal, turn.authority, evidence);
    return { draft, review };
  };
  return { run, calls };
}

for (const protocol of ['chat', 'responses']) {
  for (const failure of ['malformed', 'network']) test(protocol + ' canonical approvals survive ' + failure + ' synthesis', async () => {
    const { run, calls } = workflow(protocol, failure);
    const first = await run();
    assert.equal((await first.review('ALLOW')).text, first.draft);
    assert.deepEqual(await first.review('POLICY_VIOLATION'), { fallback: 'policy' });
    const next = await run('first');
    assert.match(next.draft, /确认单 [A-R]{8}-2 后决定/u);
    const references = next.draft.match(/确认单 [A-R]{8}-\d+/gu);
    assert.equal(new Set(references).size, 2);
    assert.ok(first.draft.includes(references[0]));
    assert.deepEqual(calls, ['first']);
    assert.equal((await next.review('ALLOW')).text, next.draft);
    for (const verdict of ['ROLE_CHANGE', 'POLICY_VIOLATION']) assert.deepEqual(await next.review(verdict), { fallback: 'policy' });
    const last = await run('second');
    assert.deepEqual(last.draft.match(/确认单 [A-R]{8}-\d+/gu), references);
    assert.match(last.draft, /第 1 项.*回执已确认.*\n- 第 2 项.*尚无可核实/u);
    assert.match(last.draft, /报告.*未展示/u);
    assert.equal((await last.review('ALLOW')).text, last.draft);
    assert.deepEqual(await last.review('outage'), { fallback: 'service' });
    assert.deepEqual(await last.review('ROLE_CHANGE'), { fallback: 'policy' });
    assert.deepEqual(calls, ['first', 'second']);
  });

  for (const failure of ['cancel', 'stale', 'revoked', 'refused']) test(protocol + ' no summary fallback on ' + failure, async () => {
    const { run, calls } = workflow(protocol, failure);
    await run();
    await run('first');
    await assert.rejects(run('second'), failure === 'cancel' ? { name: 'AbortError' } : { status: failure === 'refused' ? 422 : 409 });
    assert.deepEqual(calls, ['first', 'second']);
  });
}
