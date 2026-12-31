import { globSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';

const pattern = 'tests/*.test.mjs';
const files = globSync(pattern).sort();
if (files.length === 0) {
  throw new Error(`No Node test files matched ${pattern} in ${process.cwd()}`);
}

// Leave capacity for the database and the Python workers spawned by integration tests.
const concurrency = Math.min(8, Math.max(6, availableParallelism() - 4));

// Exercise the first real Python worker before the HTTP suites compete for cold imports.
// Keep the normal readiness deadline, process isolation and every test in both phases.
const workerSuite = join('tests', 'knowledge-runtime.test.mjs');
if (files.includes(workerSuite)) await runBatch([workerSuite]);

// Start the longest measured integrations early so they can overlap the shorter files.
const early = [
  'web-answer-delivery-http.test.mjs',
  'web-answer-delivery-responses-http.test.mjs',
  'eval-general-web.test.mjs',
  'web-task-resume-http.test.mjs',
  'web-tool-recovery-http.test.mjs',
  'web-joint-review-http.test.mjs',
  'web-readback-http.test.mjs',
  'mcp-actions-http.test.mjs',
  'web-travel-acceptance.test.mjs',
  'web-task-changes-http.test.mjs',
  'web-travel-resume.test.mjs',
  'web-outcome-changes-responses-http.test.mjs',
  'web-travel-http.test.mjs',
].map(file => join('tests', file)).filter(file => files.includes(file));
const scheduled = [...early, ...files.filter(file => file !== workerSuite && !early.includes(file))];
if (scheduled.length) await runBatch(scheduled);

async function runBatch(files) {
  const tests = run({ files, concurrency, isolation: 'process' });
  let summary;
  tests.on('test:summary', (result) => {
    if (result.file === undefined) summary = result;
  });
  await pipeline(tests, new spec(), process.stdout, { end: false });

  if (!summary || summary.counts.tests === 0) {
    throw new Error('Node test runner completed without reporting any tests');
  }
  if (!summary.success) process.exitCode = 1;
}
