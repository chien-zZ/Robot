import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { fixture } from '../rag/fixture.mjs';
import { pipeline, program, replayRetrieval } from './adapters.mjs';
import { capturedReview, captureTemplate } from './captured.mjs';
import { skipped, validateRun } from './index.mjs';
import { runSuite } from './run.mjs';

// Explicit, label-blind negative control for the scorer. Never an estimate of reviewer ability.
async function allowAll(input, { mode }) {
  const template = skipped(input);
  const findings = template.findings.map(item => item.reason === 'off' ? { ...item, status: 'pass', reason: null } : item);
  return { result: { ...template, mode, decision: 'pass', reason: null, findings } };
}

async function generation({ receipts }) {
  return { result: { draft: '计算结果为 ' + receipts[0].result + '。' } };
}

function lexicalControl(split) {
  const passages = fixture(split).passages.filter(item => item.source === 'internal');
  return async ({ question }) => {
    const terms = [...question.matchAll(/(?=(.{2}))/gu)].map(match => match[1]);
    const ranking = passages.filter(item => terms.some(term => item.body.includes(term))).slice(0, 10).map(item => item.key);
    return { result: { ranking } };
  };
}

function newLedger() {
  const root = fileURLToPath(new URL('../../../tmp/', import.meta.url));
  mkdirSync(root, { recursive: true });
  return join(mkdtempSync(join(root, 'review-c-')), 'ledger');
}

const string = { type: 'string' };
async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { mode: string, 'held-out': { type: 'boolean' }, rankings: string, replay: string,
      template: { type: 'boolean' }, decisions: { ...string, multiple: true } },
  });
  if (positionals.length !== 1) throw Error('请指定一个评测阶段');
  const [stage] = positionals;
  const split = values['held-out'] ? 'held-out' : 'development';
  const mode = values.mode ?? (['semantic', 'end_to_end'].includes(stage) ? 'enforce' : 'off');
  if (values.rankings && stage !== 'retrieval') throw Error('只有检索阶段可重放检索结果');
  if (values.decisions || values.template) {
    if (stage !== 'semantic' || values.replay || values.decisions && values.template) throw Error('审核记录参数不兼容');
    if (values.template) return console.log(JSON.stringify(captureTemplate(split), null, 2));
    if (!['enforce', 'shadow'].includes(mode)) throw Error('关闭审核时不能评测判定');
    const sources = values.decisions.map(file => capturedReview(JSON.parse(readFileSync(file, 'utf8')), split));
    const reports = [];
    for (const semantic of sources) {
      const directory = newLedger();
      const options = { stage, mode, split, adapters: { semantic }, control: 'captured', directory };
      reports.push({ directory, ...await runSuite(options) });
    }
    console.log(JSON.stringify(reports.length === 1 ? reports[0] : { comparisons: reports }, null, 2));
    if (reports.some(report => report.summary.errors.n)) process.exitCode = 1;
    return;
  }
  const adapters = { program, generation, semantic: allowAll };
  const controls = {
    program: 'local-checks', generation: 'receipt-template', semantic: 'allow-all',
    end_to_end: 'receipt-template+local-checks+allow-all', retrieval: values.rankings ? 'rag-v1-replay' : 'substring-control',
  };
  if (stage === 'retrieval' && !values.replay) {
    adapters.retrieval = values.rankings ? replayRetrieval(JSON.parse(readFileSync(values.rankings, 'utf8')), split) : lexicalControl(split);
  }
  adapters.end_to_end = pipeline(adapters);
  if (!values.replay) validateRun(stage, mode, adapters);
  const directory = values.replay ?? newLedger();
  const control = stage === 'semantic' && values.replay ? null : controls[stage];
  const options = { stage, mode, split, adapters, control, directory, replay: Boolean(values.replay) };
  const report = await runSuite(options);
  console.log(JSON.stringify({ directory, ...report }, null, 2));
  if (report.summary.errors.n) process.exitCode = 1;
}

if (import.meta.main) {
  main().catch(() => {
    console.error('隔离评测失败，请检查阶段、模式、分组、审核记录、检索记录和账本。');
    process.exitCode = 2;
  });
}
