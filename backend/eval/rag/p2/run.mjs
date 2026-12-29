import { mkdirSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { catalog, digest, pilot, provenance } from './catalog.mjs';
import { disposable } from './cluster.mjs';
import { ledger } from './ledger.mjs';
import { configured } from './provider.mjs';
import { campaignPath, publish, summarizeRun, tmp } from './report.mjs';
import { measure, validateRow } from './score.mjs';
import { smokeConfig } from './smoke.mjs';
import { web } from './web.mjs';
import { hasCredential } from './transport.mjs';

let stage = '命令与冻结题库';

export function parse(args) {
  if (!args.length) return { mode: 'check' };
  if (args.length === 1 && ['--smoke', '--pilot', '--replay'].includes(args[0])) return { mode: args[0].slice(2) };
  if (args.length === 2 && args[0] === '--batch' && /^[1-9]\d{0,2}$/u.test(args[1]) && +args[1] <= 140) {
    return { mode: 'batch', limit: +args[1] };
  }
  throw Error('参数异常');
}

export function protect(row, key, secrets) {
  const answer = row.answer ?? '';
  const secret = /(?:Bearer\s+\S+|(?:api[_-]?key|password|authorization|cookie|token)\s*["']?\s*[:=]|sk-[a-zA-Z0-9_-]{10,})/iu;
  const config = { apiKey: key, secrets };
  if (secret.test(answer) || hasCredential(answer, config)) {
    row.answer = null;
    row.previews = [];
    row.block = 'secret';
  }
  if (hasCredential(JSON.stringify(row), config)) throw Error('观测含敏感信息');
  return row;
}

export function pilotReady(results) {
  const initial = results.slice(0, pilot.length);
  return initial.length === pilot.length && initial.every((r, i) => r.id === pilot[i]) &&
    initial.some(r => r.delivered && !r.control) && initial.some(r => r.lookup && !r.control) &&
    initial.some(r => r.control?.judged) && initial.filter(r => r.technical).length < 3;
}

export function pacingDelay(completed, now) {
  return completed.length < 10 ? 0 : Math.max(0, Math.ceil(completed.at(-10) + 60001 - now));
}

export async function recordCase(config, item, observe) {
  const start = config.campaign?.start(item.id) ?? Date.now();
  const blank = () => ({ id: item.id, question: item.question, split: item.split, start, calls: [], lookups: [], events: [],
    answer: null, previews: [], terminal: null });
  let row = blank();
  try {
    await observe(item, row);
    row.ms = Date.now() - start;
    stage = '题目 ' + item.id + ' 的观测核对与保存';
    protect(row, config.apiKey, config.secrets);
    validateRow(row, item, !config.simulate);
    const result = measure(row, item);
    config.campaign?.finish(row);
    return { row, result };
  } catch {
    row = { ...blank(), failure: 'integrity', ms: Math.max(0, Date.now() - start), history: false };
    config.campaign?.finish(row);
    return { row, result: { status: 'integrity', technical: true } };
  }
}

export function mustHalt(row, failures, remaining, pending) {
  return Boolean(failures >= 3 || row.block || row.failure || !row.history || remaining === 0 && pending > 0);
}

export async function execute(config, ingest, items, state) {
  let failures = 0;
  while (items.length) {
    const passages = items[0].passages;
    let halt = false;
    stage = '临时库导入、知识库预热与网页登录';
    await web(config, passages, ingest, async observe => {
      const completed = [];
      while (items.length && items[0].passages === passages) {
        const wait = pacingDelay(completed, performance.now());
        if (wait) await delay(wait);
        const item = items.shift();
        stage = '题目 ' + item.id + ' 的预留与观测';
        const { row, result } = await recordCase(config, item, observe);
        completed.push(performance.now());
        state.rows.push(row);
        console.log(row.id, result.status, row.ms, config.campaign?.remaining() ?? 0);
        failures = result.technical ? failures + 1 : 0;
        if (mustHalt(row, failures, config.campaign?.remaining(), items.length)) {
          halt = true;
          break;
        }
      }
    });
    if (halt) return false;
  }
  return true;
}

async function live(options, order, pin, ingest, config) {
  stage = '独占账本与环境指纹';
  const campaign = ledger(campaignPath, order.map(item => item.id), pin);
  try {
    stage = '已有记录与试跑条件';
    const state = campaign.snapshot();
    const before = summarizeRun(campaign.pin, order, state, pin.implementation);
    if (state.rows.some(r => r.block || r.failure || !r.history)) throw Error('已有阻断记录');
    const batch = options.mode === 'batch';
    if (batch && !pilotReady(before.results)) throw Error('尚无可用试跑');
    const start = state.rows.length;
    const items = order.slice(start, batch ? start + options.limit : pilot.length);
    const ok = await execute({ ...config, campaign }, ingest, items, state);
    stage = '实测报告';
    const snapshot = campaign.snapshot();
    const summary = summarizeRun(campaign.pin, order, snapshot, pin.implementation);
    publish(summary, snapshot.rows);
    if (!ok || !pilotReady(summary.results) || !summary.complete && !campaign.remaining()) return 2;
    return summary.complete || !batch ? 0 : 1;
  } finally {
    campaign.close();
  }
}

export async function main(args) {
  const options = parse(args);
  const { ordered, labels } = catalog();
  const implementation = provenance(labels);
  if (options.mode === 'check') {
    console.log('离线题库核对', ordered.length, digest(implementation));
    return 0;
  }
  if (options.mode === 'replay') {
    stage = '账本重放与代码核对';
    const campaign = ledger(campaignPath, ordered.map(item => item.id), null, true);
    try {
      const state = campaign.snapshot();
      const summary = summarizeRun(campaign.pin, ordered, state, implementation);
      publish(summary, state.rows);
      return summary.complete ? 0 : 1;
    } finally {
      campaign.close();
    }
  }
  mkdirSync(tmp, { recursive: true });
  const smoke = options.mode === 'smoke';
  stage = '只读候选配置';
  const config = smoke ? smokeConfig() : await configured();
  let code = 2;
  stage = '临时集群启动';
  await disposable(async (environment, ingest) => {
    const pin = { ...config.pin, implementation, environment };
    if (!smoke) {
      code = await live(options, ordered, pin, ingest, config);
      return;
    }
    const order = ordered.filter(item => ['D01', 'R02'].includes(item.id));
    const state = { rows: [], reservations: [], interrupted: [] };
    const ok = await execute(config, ingest, [...order], state);
    const summary = summarizeRun(pin, order, state);
    publish(summary, state.rows);
    if (ok && summary.results[0]?.selected && summary.results[0].citation.exact && summary.results[1]?.control.repaired) code = 0;
  });
  return code;
}

if (import.meta.main) {
  try { process.exitCode = await main(process.argv.slice(2)); }
  catch {
    console.error('评测停止，请检查' + stage + '。禁止清空账本。');
    process.exitCode = 2;
  }
}
