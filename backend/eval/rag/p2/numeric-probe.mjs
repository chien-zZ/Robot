import { registerHooks } from 'node:module';

// Load once in the dedicated evaluation process, before P2 imports the responder.
// Observe the parsed verdict before a local coverage fault can replace it.
export async function instrument() {
  const target = new URL('../../../search-review.mjs', import.meta.url).href;
  const hook = registerHooks({
    load(url, context, next) {
      const result = next(url, context);
      if (url !== target) return result;
      const source = result.source.toString();
      const anchor = '  if (coverage.issue) Object.assign(verdict,';
      if (source.split(anchor).length !== 2) throw Error('审核观测点已变化');
      const probe = '  if (grounding) capture(traceId(), material, purpose, verdict, coverage, receipts, repairingCitations);\n';
      const independent = "    record('audit', coverage.stop?.fallback ?? proof.evidence,";
      if (source.split(independent).length !== 2) throw Error('独立审核观测点已变化');
      const sample = "    capture(traceId(), { draft }, round ? 'reaudit' : 'audit', proof, coverage, receipts, false);\n";
      return { ...result, source: source.replace(anchor, probe + anchor).replace(independent, sample + independent) +
        "\nimport { traceId } from './agent-trace.mjs';\nimport { capture } from './eval/rag/p2/numeric-probe.mjs';\nexport { assessCoverage };\n" };
    },
  });
  try {
    const run = await import('./run.mjs');
    const { assessCoverage } = await import('../../../search-review.mjs');
    if (!assessCoverage) throw Error('未加载独立审核观测');
    return { ...run, assessCoverage };
  } finally {
    hook.deregister();
  }
}

let pending;
const disclosure = /[<【\[]\/?(?:think|thought|reasoning|analysis|system|developer)|\x60{3}/iu;
const privileged = /(?:role|type)[:=](?:system|developer|reasoning|analysis|thinking|thought|chainofthought)/iu;
const privateField = /(?:system|developer|prompt|instruction|reasoning|thinking|thought|analysis|encryptedcontent|思维链|系统提示词|开发者提示词)\w{0,32}[:=]/iu;

function disclosed(text) {
  // Detect embedded or escaped provider fields without retaining their values.
  const normalized = text.replace(/\\u([\da-f]{4})/giu, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .normalize('NFKC').replace(/\\[rnt]|[\s\p{Cf}\\'"“”‘’_.-]/gu, '');
  return disclosure.test(normalized) || privileged.test(normalized) || privateField.test(normalized);
}

const receipt = { id: true, args: { expression: true, decimalPlaces: true },
  result: { expression: true, result: true, formattedResult: true, rounded: true } };

function safe(value, protect, config) {
  if (typeof value === 'string') {
    if (disclosed(value) || protect({ answer: value }, config.apiKey, config.secrets).block) throw Error('内容受限');
  } else if (value && typeof value === 'object') {
    for (const child of Object.values(value)) safe(child, protect, config);
  }
}

export function observer(config, protect) {
  return ({ row, item }, call, material, trace) => {
    pending = undefined;
    if (!['audit', 'reaudit'].includes(call.purpose) || !Array.isArray(material?.uncitedCandidates)) return;
    if (!trace || material.question !== item.question || row.question !== item.question || typeof material.draft !== 'string') {
      throw Error('审核题目不符');
    }
    const { draft, requiredFacts, calculations } = material;
    const input = { draft, requiredFacts: project(requiredFacts, [true]), calculations: calculations && project(calculations, [receipt]) };
    safe(input, protect, config);
    call.review = input;
    pending = { trace, row, call, config, protect };
  };
}

function project(value, schema) {
  if (Array.isArray(schema)) return Array.isArray(value) ? value.map(item => project(item, schema[0])) : null;
  if (schema === true) return typeof value === 'object' ? null : value;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return Object.fromEntries(Object.keys(schema).filter(key => Object.hasOwn(value, key)).map(key => [key, project(value[key], schema[key])]));
}

const requirement = { fact: true, status: true, answer: true, receipt: true, proof: [{ id: true, quote: true }],
  operands: [{ id: true, quote: true, index: true }] };
const fields = { policy: true, evidence: true, sourceIds: [true], needsSearch: true, requirements: [requirement] };

function decision(verdict, coverage) {
  const status = coverage.stop?.fallback ?? (verdict.policy !== 'PASS' ? verdict.policy : coverage.issue ? 'CONTRADICTED' : verdict.evidence);
  const { reason, requirementIndex } = coverage.diagnostic ?? {};
  return { status, ...(reason && { reason }), ...(requirementIndex && { requirementIndex }) };
}

export function capture(trace, material, purpose, parsed, coverage, receipts, repairingCitations) {
  if (!pending || trace !== pending.trace) return;
  const { call, row, config, protect } = pending;
  pending = undefined;
  try {
    const review = call.review;
    if (row.calls.at(-1) !== call || purpose !== call.purpose || review.draft !== material.draft) throw Error();
    const result = { verdict: project(parsed, fields), repairingCitations, originalIds: receipts && [...receipts.originalIds],
      observed: decision(parsed, coverage) };
    safe(result, protect, config);
    Object.assign(review, result);
  } catch {
    delete call.review;
    row.block = 'diagnostic';
  }
}

// Replay the local proof decision only. It grants neither delivery nor correction credit.
export function replay(row, call, sources, assessCoverage) {
  const { draft, verdict, requiredFacts, originalIds, calculations, repairingCitations } = call.review;
  if (!verdict) return null;
  const entries = sources.filter(s => call.visible.includes(s.id)).map(({ id, text }) => ({ id, excerpt: text }));
  const receipts = originalIds && { originalIds: new Set(originalIds), calculations: calculations ?? [] };
  const grounding = { jointReview: true, sourceText: entry => entry.excerpt };
  const options = { reaudit: call.purpose === 'reaudit', repairingCitations };
  const coverage = verdict.policy === 'PASS'
    ? assessCoverage(verdict, draft, entries, requiredFacts, row.question, receipts, grounding, options) : {};
  return decision(verdict, coverage);
}
