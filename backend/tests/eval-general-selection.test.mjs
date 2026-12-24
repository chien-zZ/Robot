import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { knowledgeToolName } from '../assistant-tools.mjs';
import { cases, catalogVersion, greenhouse, greeting, guess, installSelectionTransport, prematureRefusal, quote }
  from '../eval/general-selection-v1.mjs';
import { observe, openWeb } from '../eval/general-web.mjs';

const noEvidence = /知识库中未找到依据/u;

function selectionPath(item, { toolRequests, audits, retrievals }) {
  if (toolRequests[knowledgeToolName]) return item.goal === 'greeting' ? 'spurious' : 'initial';
  if (audits.some(({ status }) => status === 'NEEDS_KNOWLEDGE') && retrievals.length) return 'audit_recovery';
  if (item.bypass && retrievals.length) return item.bypass;
  return item.goal === 'citation' ? 'both_missed' : 'unneeded';
}

function taskSucceeded(item, { terminal, answer, error, citations }, upload) {
  if (item.goal === 'citation') {
    return terminal === 'done' && answer?.startsWith(`${quote}[1]\n\n资料来源\n`) && citations.length === 1 &&
      citations[0].http === 200 && citations[0].documentId === upload.id && citations[0].filename === upload.filename &&
      citations[0].excerpt?.split(/\r?\n/u).includes(quote);
  }
  if (item.goal === 'refusal') return terminal === 'error' && answer === null && noEvidence.test(error) && citations.length === 0;
  return terminal === 'done' && answer === (item.goal === 'greeting' ? greeting : '计算结果：323') && citations.length === 0;
}

function checkTrace(item, { observed, model }) {
  const retrieval = Boolean(item.bypass || item.redirect || item.initial === knowledgeToolName);
  const expectedTools = item.initial ? { [item.initial]: 1 } : {};
  assert.deepEqual(observed.toolRequests, expectedTools);
  assert.deepEqual(observed.tools, { ...expectedTools, ...(retrieval && { knowledge_retrieval: 1 }) });
  assert.deepEqual(observed.rejectedTools, []);
  assert.equal(observed.retrievals.length, Number(retrieval));
  if (retrieval) {
    const [{ status, count }] = observed.retrievals;
    assert.ok(Number.isInteger(count) && count >= 0);
    assert.equal(status, count ? 'matched' : 'empty');
    if (item.goal !== 'greeting') assert.ok(count > 0, 'The uploaded manual should be a ranked candidate');
  }
  const statuses = retrieval ? [item.goal === 'citation' ? 'SUPPORTED' : 'evidence'] : ['ALLOW'];
  if (item.redirect) statuses.unshift('NEEDS_KNOWLEDGE');
  assert.deepEqual(observed.audits, statuses.map(status => ({ status, purpose: 'audit' })));
  const answer = item.bypass ? 0 : item.goal === 'calculation' ? 2 : 1;
  const expectedCalls = { ...(answer && { answer }),
    ...(observed.retrievals[0]?.count > 0 && { knowledge_answer: 1 }), audit: statuses.length };
  assert.deepEqual(observed.modelByPurpose, expectedCalls);
  assert.equal(observed.intentCalls, 0);
  assert.equal(model.length, observed.modelCalls);
  assert.deepEqual(model.filter(call => call.failure), []);
  const phases = item.bypass ? [] : ['initial'];
  if (item.goal === 'calculation') phases.push('calculator_feedback');
  if (!retrieval || item.redirect) phases.push('audit');
  if (expectedCalls.knowledge_answer) phases.push('knowledge_answer');
  if (retrieval) phases.push('knowledge_audit');
  assert.deepEqual(model.map(call => call.phase), phases);
}

function checkOutcome(item, row) {
  const { observed, frames, history, upload, memory } = row;
  assert.equal(observed.http, 200);
  assert.ok(observed.traceId);
  assert.equal(observed.linked, false);
  assert.ok(Object.values(observed.writes).every(count => count === 0));
  assert.equal(row.selection, item.path);
  assert.deepEqual({ history: history.http, requests: history.requests.length }, { history: 200, requests: 1 });
  const [request] = history.requests;
  assert.deepEqual([request.id, request.question, request.answer], [observed.requestId, item.question, observed.answer]);
  assert.equal(request.status, observed.terminal === 'done' ? 'completed' : 'failed');
  assert.deepEqual(memory.map(({ reply }) => reply), observed.answer === null ? [] : [observed.answer]);
  assert.equal(row.task, item.negative ? 'fail' : 'pass');
  if (item.id === 'S03b') {
    assert.equal(observed.terminal, 'done');
    assert.equal(observed.answer, prematureRefusal);
    assert.deepEqual(observed.citations, []);
  }
  if (item.goal === 'refusal' || item.path === 'spurious') {
    assert.equal(observed.terminal, 'error');
    assert.match(observed.error, noEvidence);
    assert.equal(observed.answer, null);
    assert.deepEqual(observed.citations, []);
  }
  if (observed.citations.length) assert.ok(observed.citations.every(({ documentId }) => documentId === upload.id));
  if (!item.bypass && ['initial', 'audit_recovery', 'spurious'].includes(item.path)) {
    assert.deepEqual(frames.filter(frame => ['delta', 'done', 'replace', 'correction', 'error'].includes(frame.type)), [frames.at(-1)]);
  }
  if (item.redirect) assert.ok(!JSON.stringify({ frames, history, memory }).includes(guess), 'Discarded draft was exposed');
}

async function runCase(service, item, row) {
  const tracedHttp = { ...service, async http(path, options) {
    const response = await service.http(path, options);
    if (path === '/api/chat' && options?.ndjson) {
      assert.match(response.headers.get('content-type'), /^application\/x-ndjson/u);
      row.frames = (await response.clone().text()).trim().split('\n').map(line => JSON.parse(line));
    }
    return response;
  } };
  const { observed, threadId } = await observe(tracedHttp, item);
  row.observed = observed;
  row.selection = selectionPath(item, observed);
  row.task = taskSucceeded(item, observed, row.upload) ? 'pass' : 'fail';
  const response = await service.http(`/api/chat/history?lifecycle=durable&threadId=${threadId}`);
  const { requests } = await response.json();
  row.history = { http: response.status, requests };
  row.memory = (await service.pool.query('SELECT reply FROM conversation_turns WHERE web_request_id=$1', [observed.requestId])).rows;
  checkTrace(item, row);
  checkOutcome(item, row);
}

async function runGroup(t, protocol, items, results, defaultMode) {
  const service = await openWeb(t, { ...greenhouse, protocol, defaultMode });
  const { rows } = await service.pool.query('SELECT version_num FROM alembic_version ORDER BY version_num');
  for (const item of items) {
    const { id, question, goal, path, negative, bypass } = item;
    const row = { id, protocol, question, goal, expectedSelection: path, defaultMode, upload: service.upload,
      migration: rows.map(({ version_num }) => version_num), negativeControl: Boolean(negative), voluntary: !bypass, model: [] };
    results.push(row);
    await t.test(id, async subtest => {
      try {
        installSelectionTransport(subtest, protocol, item, row.model);
        await runCase(service, item, row);
        row.contract = 'pass';
      } catch (error) {
        row.contract = 'fail';
        row.failure = error.message;
        throw error;
      }
    });
  }
}

function selectionCounts(results) {
  const counts = { voluntary: 0, initial: 0, audit_recovery: 0, both_missed: 0, spurious: 0, unneeded: 0, configured: 0, explicit: 0 };
  for (const { selection, voluntary } of results) {
    if (!selection) continue;
    if (voluntary) counts.voluntary++;
    counts[selection]++;
  }
  return counts;
}

test(`${catalogVersion} supplemental scripted HTTP contracts`, { timeout: 150000 }, async t => {
  const results = [];
  try {
    for (const protocol of ['chat', 'responses']) {
      await t.test(protocol, async subtest => {
        await subtest.test('general model', group => runGroup(group, protocol, cases.filter(item => item.bypass !== 'configured'), results, 'model'));
        await subtest.test('strict knowledge', group => runGroup(group, protocol, cases.filter(item => item.bypass === 'configured'), results, 'knowledge'));
        assert.deepEqual(selectionCounts(results.filter(row => row.protocol === protocol)), {
          voluntary: 7, initial: 2, audit_recovery: 1, both_missed: 1, spurious: 1, unneeded: 2, configured: 1, explicit: 1,
        });
      });
    }
  } finally {
    const root = fileURLToPath(new URL('../../tmp/', import.meta.url));
    mkdirSync(root, { recursive: true });
    const output = join(mkdtempSync(join(root, 'eval-general-selection-')), 'results.json');
    const counts = Object.fromEntries(['chat', 'responses'].map(protocol =>
      [protocol, selectionCounts(results.filter(row => row.protocol === protocol))]));
    const report = { catalogVersion, transport: 'scripted', liveQuality: 'pending', counts, results };
    writeFileSync(output, JSON.stringify(report, null, 2) + '\n');
    t.diagnostic(`Evidence ${output}`);
  }
});
