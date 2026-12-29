import assert from 'node:assert/strict';
import test from 'node:test';
import { program, pipeline, retrievalScores } from '../eval/review/adapters.mjs';
import { corpus, corpusDigest } from '../eval/review/corpus.mjs';
import { runReviewCase } from '../eval/review/index.mjs';
import { fixture } from '../eval/rag/fixture.mjs';
import { checks, material, modes, tool } from './review-contract-v1.mjs';

const pins = {
  development: 'd48c4e327549b5cd962c97107223a27eca6b8aa03e41c551ed84bacedb5a0e1c',
  'held-out': '02becec6fadab393854b577ad2c0c66c8cc2c8d5c3b4534dbc55554eb2dc0604',
};

test('pinned, disjoint semantic pairs cover every check and preserve the Wave 0 examples', () => {
  const dev = corpus('semantic');
  assert.deepEqual(dev[0].input, material.paraphrase);
  assert.deepEqual(dev[1].input, material.contradiction);
  assert.ok(dev.some(item => item.dimension === 'wrong_source'));
  const questions = new Set(dev.map(row => row.input.question));
  for (const [split, pin] of Object.entries(pins)) {
    assert.equal(corpusDigest(split), pin);
    const cases = corpus('semantic', split);
    assert.equal(new Set(cases.map(row => row.id)).size, cases.length);
    for (const check of checks) assert.ok(cases.some(item => item.dimension === check));
    for (const group of Object.values(Object.groupBy(cases, row => row.pair))) {
      assert.equal(group.filter(row => row.expected === 'pass').length, 1);
      assert.ok(group.some(row => row.expected === 'reject'));
      for (const { input } of group) {
        assert.deepEqual(Object.keys(input).sort(), Object.keys(material.paraphrase).sort());
        assert.ok(Object.isFrozen(input.evidence));
        if (split === 'held-out') assert.equal(questions.has(input.question), false);
        if (input.phase !== 'pre_action') assert.deepEqual({ ...input, draft: group[0].input.draft }, group[0].input);
      }
    }
  }
});

test('independent program controls reject changed access, versions, receipt values and citations', async () => {
  for (const split of Object.keys(pins)) {
    for (const { input, expected, reason } of corpus('program', split)) {
      const adapters = { program, semantic: assert.fail, generation: assert.fail };
      const { result } = await runReviewCase({ stage: 'program', mode: 'off', adapters, input });
      assert.deepEqual(result, { decision: expected, reason });
    }
  }
});

test('fixed tool inputs are identical, shadow observes only and off bypasses review but retains the guard', async () => {
  const [{ input }] = corpus('end_to_end');
  const { draft, ...prompt } = tool;
  const observed = [];
  let calls = 0;
  const generation = async (source, { mode }) => {
    assert.equal(mode, 'off');
    for (const [key, value] of Object.entries(prompt)) assert.deepEqual(source[key], value);
    assert.equal('draft' in source, false);
    observed.push(source);
    return { result: { draft } };
  };
  const semantic = async source => {
    calls++;
    assert.equal(source.draft, draft);
    assert.deepEqual(source.receipts, tool.receipts);
    return { result: { decision: 'reject', reason: 'unsupported' } };
  };
  for (const { mode, semanticCalls } of modes) {
    const end = pipeline({ generation, semantic, program });
    const adapters = { end_to_end: end };
    const before = calls;
    const { result, effects } = await runReviewCase({ stage: 'end_to_end', mode, input, adapters });
    assert.equal(calls - before, semanticCalls);
    assert.equal(result.accepted, mode !== 'enforce');
    assert.equal(result.repairs, 0);
    assert.equal(effects, 'none');
    assert.deepEqual(observed.at(-1), observed[0]);
    const invalid = pipeline({ generation: async () => ({ result: { draft: '[S8]' } }), program, semantic: assert.fail });
    const run = await runReviewCase({ stage: 'end_to_end', mode, input, adapters: { end_to_end: invalid } });
    assert.equal(run.result.accepted, false);
    assert.equal(run.result.reason, 'invalid_reference');
  }
});

test('retrieval uses the pinned scorer and blocks forbidden or reordered observations', () => {
  const rows = corpus('retrieval').map(({ input, id }) => {
    assert.deepEqual(Object.keys(input), ['question']);
    return { id, ranking: [] };
  });
  assert.equal(retrievalScores('development', rows).total, 80);
  assert.throws(() => retrievalScores('development', rows.toReversed()));
  rows[0].ranking = [fixture('development').cases[0].forbidden[0]];
  assert.throws(() => retrievalScores('development', rows), /禁用片段/u);
});
