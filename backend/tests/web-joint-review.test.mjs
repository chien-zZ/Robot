import assert from 'node:assert/strict';
import test from 'node:test';
import { durableReview, fixture, passages } from './knowledge-handoff-fixture.mjs';
import {
  clarify, conflictingRate, jointCases, jointProgram, jointQuestion, otherFact, otherRate, paraphrase, procedure, rate, shownEquation,
} from './web-joint-review-fixture.mjs';

for (const protocol of ['chat', 'responses']) {
  for (const [name, spec] of Object.entries(jointCases)) {
    test(`${protocol} joint verification: ${name}`, async t => {
      const alternate = spec.conflict ? conflictingRate : otherRate;
      const evidence = t.mock.fn(async () => passages([rate + procedure, alternate + otherFact]));
      const program = jointProgram(protocol, spec, undefined, alternate);
      const traffic = fixture(t, protocol, { evidence, validateEvidence: async () => true }, program.respond);
      const job = durableReview(t, traffic.answer, { policy: { generationRequests: 3 } });
      if (spec.delivered) {
        await job.ask(jointQuestion(spec));
        const [saved] = job.saved;
        assert.equal(job.saved.length, 1);
        assert.deepEqual(job.events.at(-1), ['send', saved[1]]);
        if (spec.ambiguous) assert.equal(saved[1], clarify);
        else {
          assert.ok(saved[1].includes(paraphrase));
          assert.equal(saved[1].includes('`' + shownEquation + '`'), !spec.procedureOnly);
          if (spec.punctuation) assert.ok(saved[1].startsWith(rate + '[1]，\n'));
        }
      } else {
        await assert.rejects(job.ask(jointQuestion(spec)), { status: 422,
          message: spec.conflict ? /资料存在冲突/u : /知识库中未找到依据/u });
        assert.deepEqual(job.saved, []);
        assert.deepEqual(job.events, [['step', '已检索到 2 条知识库资料']]);
      }
      assert.equal(evidence.mock.callCount(), 1);
      const invalidReceipt = spec.receipt !== undefined || (spec.noDispatch && !spec.procedureOnly);
      const expected = ['answer', 'knowledge_answer', ...(!spec.noDispatch ? ['knowledge_answer'] : [])];
      if (!invalidReceipt) expected.push('audit');
      assert.deepEqual(program.purposes, expected);
      assert.equal(traffic.count(), expected.length);
      if (invalidReceipt) assert.equal(job.modelTurn.budget.taskUsage().reviewed, 0);
    });
  }
}
