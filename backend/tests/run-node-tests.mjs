import { globSync } from 'node:fs';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';

const pattern = 'tests/*.test.mjs';
const files = globSync(pattern).sort();
if (files.length === 0) {
  throw new Error(`No Node test files matched ${pattern} in ${process.cwd()}`);
}

// Start the longest measured integrations early so they can overlap the shorter files.
const early = [
  'web-answer-delivery-http.test.mjs',
  'web-answer-delivery-responses-http.test.mjs',
  'eval-general-web.test.mjs',
  'web-task-resume-http.test.mjs',
  'web-tool-recovery-http.test.mjs',
  'web-joint-review-http.test.mjs',
].map(file => join('tests', file)).filter(file => files.includes(file));
const scheduled = [...early, ...files.filter(file => !early.includes(file))];

const tests = run({ files: scheduled, concurrency: 6, isolation: 'process' });
let summary;
tests.on('test:summary', (result) => {
  if (result.file === undefined) summary = result;
});
await pipeline(tests, new spec(), process.stdout, { end: false });

if (!summary || summary.counts.tests === 0) {
  throw new Error('Node test runner completed without reporting any tests');
}
if (!summary.success) process.exitCode = 1;
