import assert from 'node:assert/strict';
import test from 'node:test';
import { cases, scenario } from './f3b-bindings-fixture.mjs';
import { durableReview, fixture } from './knowledge-handoff-fixture.mjs';

for (const protocol of ['chat', 'responses']) {
  for (const kind of cases) {
    test(`${protocol} offline proposal and binding: ${kind}`, async t => {
      const spec = scenario(kind, protocol);
      const model = fixture(t, protocol, undefined, spec.respond);
      const web = durableReview(t, (text, history, rules, options) => model.answer(text, history, rules, {
        ...options, localToolRegistrations: spec.registrations, onTaskPlan() {},
      }));
      if (spec.delivered) {
        await web.ask(spec.question);
        assert.equal(web.saved.length, 1);
        assert.match(web.saved[0][1], kind === 'preview' ? /尚未执行/u : /实测合计 4311/u);
      } else {
        await assert.rejects(web.ask(spec.question), { status: 422 });
        assert.equal(web.saved.length, 0);
      }
      assert.deepEqual(spec.stages, spec.expectedStages);
      assert.equal(spec.effects.length, spec.expectedEffects);
    });
  }
}
