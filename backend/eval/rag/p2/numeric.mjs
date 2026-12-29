import { hash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { catalog, digest, drift, pilot, provenance } from './catalog.mjs';
import { ceiling, ledger } from './ledger.mjs';
import { instrument, observer, replay } from './numeric-probe.mjs';

export const targets = 'D03 D04 D10 D14 D18 D23 D24 D25 D26 D27 D30 D35 D36 D40 D68 H03 H04 H12 H13 H14 H16 H18 H19 H32'.split(' ');
export const caps = { before: 160, after: 640 };
const baseline = '483f29cfcddb9a11d7cb4a2f87d4e587dfd96c6fd35a1cf4def66868f2e77c2a';
const root = realpathSync(process.cwd());
const shared = join(root, 'tmp');
const directory = phase => join(shared, 'rag-numeric-v1-' + phase);
const ids = items => items.map(item => item.id);
const subset = items => items.filter(item => targets.includes(item.id));

function check(test) {
  if (!test) throw Error('试验核对失败');
}

export function bounded(journal, phase) {
  const remaining = () => caps[phase] - (ceiling - journal.remaining());
  check(caps.before + caps.after === 800 && remaining() >= 0 && journal.pin.phase === phase && journal.pin.cap === caps[phase]);
  const withinBudget = operation => id => {
    check(remaining() > 0);
    return operation.call(journal, id);
  };
  return { ...journal, remaining, start: withinBudget(journal.start), reserve: withinBudget(journal.reserve) };
}

export function parseTrial(args) {
  const [mode, value] = args;
  if (!args.length) return { mode: 'check' };
  if (args.length === 1 && ['--smoke', '--before', '--pilot'].includes(mode)) {
    return { mode, phase: mode === '--before' ? 'before' : 'after' };
  }
  if (args.length === 2 && mode === '--batch' && /^[1-9]\d{0,2}$/u.test(value) && +value <= 140) return { mode, phase: 'after', limit: +value };
  if (args.length === 2 && mode === '--replay' && Object.hasOwn(caps, value)) return { mode, phase: value };
  throw Error('参数异常');
}

export function productDrift(prior, implementation, workspace) {
  const runtime = prior.revisions.at(-1).implementation;
  const code = { ...runtime.code };
  for (const name of ['numeric', 'numeric-probe', 'run', 'provider', 'transport', 'report']) {
    const path = 'backend/eval/rag/p2/' + name + '.mjs';
    code[path] = hash('sha256', readFileSync(join(workspace, path)));
  }
  return drift({ ...runtime, code }, implementation);
}

function frozen(implementation, phase, live) {
  const prior = JSON.parse(readFileSync(join(shared, 'rag-p2-report-deMYMQ/summary.json')));
  check(digest(prior) === baseline && prior.complete && existsSync(join(root, '.git')));
  const product = productDrift(prior, implementation, root);
  if (live) {
    const snapshot = realpathSync(join(import.meta.dirname, '../../../..'));
    check(dirname(snapshot) === shared && realpathSync(shared) === shared);
    check(phase === 'before' ? !product.length : product.length && product.every(path =>
      /^backend\/(?:knowledge-answer|knowledge-calculation|search-review)\.mjs$/u.test(path)));
  }
  console.log('相对历史实现', product);
  return prior;
}

export function pairing(summary, rows, prior, api) {
  const sameCode = !summary.changed.length;
  const cases = rows.map((row, i) => {
    const original = prior.results.find(result => result.id === row.id);
    const reviews = row.calls.flatMap((call, index) => {
      if (!call.review) return [];
      const result = replay(row, call, api.sourceList(row), api.assessCoverage);
      const observed = call.review.observed ?? null;
      const response = row.events.findIndex(event => event.stage === 'model.response' && event.attempt === index + 1);
      const event = row.events.slice(response + 1).find(e => ['model.request', 'model.response', 'audit'].includes(e.stage));
      if (observed) {
        check(response >= 0 && row.events[response].status === 'received' && event?.stage === 'audit');
        check(event.purpose === call.purpose && event.status === observed.status);
        if (sameCode) check(digest(result) === digest(observed));
      }
      return [{ attempt: index + 1, purpose: call.purpose, input: digest(call.review), observed, replayed: result }];
    });
    return { id: row.id, split: row.split, historical: original.status, current: summary.results[i].status, reviews };
  });
  const summarize = results => api.summarize(subset(results));
  const historical = Object.fromEntries(Object.entries(prior.splits).map(([key, split]) => [key, split.overall]));
  const mismatches = field => cases.filter(c => c.reviews.some(r => r[field]?.reason === 'numeric_fact_mismatch'));
  const proof = 'audit_proof_failed';
  const newProofFailures = ids(cases.filter(c => c.historical !== proof && c.current === proof));
  const noLongerProofFailures = ids(cases.filter(c => c.historical === proof && c.current !== proof));
  const targeted = { historical: summarize(prior.results), current: summarize(summary.results) };
  return { baseline, historical, cases, targeted, newProofFailures, noLongerProofFailures,
    observedMismatch: ids(mismatches('observed')), replayMismatch: ids(mismatches('replayed')) };
}

function readBefore(order, implementation, api, prior) {
  const journal = ledger(directory('before'), ids(order), null, true);
  try {
    const state = bounded(journal, 'before').snapshot();
    const summary = api.summarizeRun(journal.pin, order, state, implementation);
    check(summary.complete && journal.pin.baseline === baseline);
    const { cases, observedMismatch, replayMismatch } = pairing(summary, state.rows, prior, api);
    return { reservations: state.reservations.length, digests: summary.digests, results: summary.results, cases, observedMismatch, replayMismatch };
  } finally {
    journal.close();
  }
}

async function campaign(options, trial, config, pin, ingest) {
  const { phase, mode, limit } = options;
  const { api, order, implementation, prior, before } = trial;
  const offline = mode === '--replay';
  const journal = ledger(directory(phase), ids(order), pin, offline);
  try {
    const campaign = bounded(journal, phase);
    check(campaign.pin.baseline === baseline);
    const state = campaign.snapshot();
    let ok = true;
    if (!offline) {
      const previous = api.summarizeRun(campaign.pin, order, state, implementation);
      check(!state.rows.some(row => row.block || row.failure || !row.history));
      if (mode === '--batch') check(api.pilotReady(previous.results));
      const start = state.rows.length;
      const end = mode === '--pilot' ? pilot.length : start + (limit ?? order.length);
      ok = await api.execute({ ...config, campaign }, ingest, order.slice(start, end), state);
    }
    const snapshot = campaign.snapshot();
    const summary = api.summarizeRun(campaign.pin, order, snapshot, implementation);
    summary.numeric = { ...pairing(summary, snapshot.rows, prior, api), before, remaining: campaign.remaining() };
    api.publish(summary, snapshot.rows);
    if (!ok || !offline && (phase === 'after' && !api.pilotReady(summary.results) || !summary.complete && !campaign.remaining())) return 2;
    return summary.complete || mode === '--pilot' ? 0 : 1;
  } finally {
    journal.close();
  }
}

async function main(args) {
  const options = parseTrial(args);
  const { mode, phase } = options;
  const { ordered, labels } = catalog();
  const diagnostic = subset(ordered);
  check(digest(ids(diagnostic)) === digest(targets) && diagnostic.filter(item => item.split === 'development').length === 15);
  const implementation = provenance(labels);
  const live = ['--before', '--pilot', '--batch'].includes(mode);
  const prior = frozen(implementation, phase, live);
  const api = { ...await instrument(), ...await import('./report.mjs'), ...await import('./score.mjs'), ...await import('./evidence.mjs') };
  if (mode === 'check') {
    console.log('离线核对', digest(implementation), ordered.length, ids(diagnostic));
    return 0;
  }
  const smoke = mode === '--smoke';
  const before = !smoke && phase === 'after' ? readBefore(diagnostic, implementation, api, prior) : undefined;
  const order = phase === 'before' ? diagnostic : ordered;
  const trial = { api, order, implementation, prior, before };
  if (mode === '--replay') return campaign(options, trial);
  mkdirSync(api.tmp, { recursive: true });
  const { disposable } = await import('./cluster.mjs');
  const config = smoke ? (await import('./smoke.mjs')).smokeConfig(prior.pin.protocol)
    : await (await import('./provider.mjs')).configured(join(root, '.qq-console/settings.json'));
  if (!smoke) check(Object.entries(config.pin).every(([key, value]) => digest(value) === digest(prior.pin[key])));
  config.secrets ??= new Set();
  config.observeAudit = observer(config, api.protect);
  let code = 2;
  await disposable(async (environment, ingest) => {
    const pin = { ...config.pin, implementation, environment, baseline, ...(smoke ? {} : { phase, cap: caps[phase] }) };
    if (!smoke) {
      check(digest(environment) === digest(prior.pin.environment));
      code = await campaign(options, trial, config, pin, ingest);
      return;
    }
    const items = ordered.filter(item => ['D01', 'R02'].includes(item.id));
    const state = { rows: [], reservations: [], interrupted: [] };
    const ok = await api.execute(config, ingest, [...items], state);
    const summary = api.summarizeRun(pin, items, state);
    summary.numeric = pairing(summary, state.rows, prior, api);
    api.publish(summary, state.rows);
    const reviews = summary.numeric.cases.flatMap(item => item.reviews);
    if (ok && summary.results[0].selected && summary.results[0].citation.exact && summary.results[1].control.repaired &&
        reviews.length === 3 && reviews.every(r => r.observed && digest(r.observed) === digest(r.replayed))) code = 0;
  });
  return code;
}

if (import.meta.main) {
  try { process.exitCode = await main(process.argv.slice(2)); }
  catch {
    console.error('数字评测停止。请核对根目录、快照、候选、试跑条件和账本，禁止重建账本。');
    process.exitCode = 2;
  }
}
