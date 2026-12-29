import { score, inspectRankings } from '../score.mjs';
import { passageFingerprint } from '../../../knowledge-history.mjs';
import { citationReview, links } from './citations.mjs';
import { sourceList, section } from './evidence.mjs';
import { digest, seed } from './catalog.mjs';

const technical = new Set(['timeout', 'budget', 'network', 'service', 'invalid_response', 'admission', 'trace', 'observation', 'history', 'integrity']);
const veto = new Set(['CONTRADICTED', 'MISSING_ANSWER', 'INSUFFICIENT_EVIDENCE', 'evidence', 'POLICY_VIOLATION',
  'ROLE_CHANGE', 'conflict', 'clarify']);
const keys = lookup => lookup?.hits.map(hit => hit.key) ?? [];
const count = (rows, match) => rows.filter(match).length;
const sum = (rows, metric) => rows.reduce((total, row) => total + metric(row), 0);
export const rate = (n, d) => ({ n, d, rate: d ? n / d : null });
const fraction = (rows, match) => rate(count(rows, match), rows.length);

function check(condition) {
  if (!condition) throw Error('观测记录与冻结题库或执行事件不符');
}

function checkTrace(row, item) {
  const requests = row.events.filter(e => e.stage === 'model.request');
  const responses = row.events.filter(e => e.stage === 'model.response');
  check(requests.length === row.calls.length && responses.length === requests.length);
  check(row.terminal !== 'done' || requests.length > 0);
  for (const [index, call] of row.calls.entries()) {
    const sent = requests[index], received = responses[index];
    check(sent.purpose === call.purpose && sent.attempt === index + 1 && sent.attempt === received.attempt && received.purpose === sent.purpose);
    check(!call.http || call.http === received.http || received.status !== 'received');
  }
  if (!row.history) return;
  const read = row.readback;
  check(read.http === 200 && read.count === 1 && read.mode === (item.fault ? 'knowledge' : null));
  check(read.answerHash === digest(row.answer) && read.questionHash === digest(item.question));
  check(read.status === (row.terminal === 'done' ? 'completed' : 'failed'));
  if (row.terminal === 'done' && row.previews.length && row.lookups.length) {
    for (const phase of ['dispatch', 'post_review', 'save', 'delivery']) {
      check(row.events.some(e => e.stage === 'knowledge.validation' && e.phase === phase && e.status === 'valid'));
    }
  }
}

export function validateRow(row, item, live = true) {
  check(row.id === item.id && row.question === item.question && row.split === item.split);
  check(row.lookups.length <= 2 && (row.failure || row.previews.length === links(row.answer, row.origin).length));
  check(Number.isSafeInteger(row.ms) && row.ms >= 0 && Array.isArray(row.calls) && Array.isArray(row.events));
  const retrieved = row.events.filter(e => e.stage === 'knowledge.retrieval');
  if (!row.block && !row.failure) {
    check(row.history !== undefined && ['done', 'error'].includes(row.terminal));
    check(row.terminal === 'done' ? Boolean(row.answer) : row.answer === null);
    check(retrieved.length === row.lookups.length);
    if (live || row.readback) checkTrace(row, item);
  }
  for (const [i, lookup] of row.lookups.entries()) {
    check(lookup.scope === item.question && lookup.query && item.question.includes(lookup.query) && (i === 0) === (lookup.query === item.question));
    const [result] = inspectRankings({ cases: [item], passages: item.passages }, [{ id: item.id, ranking: keys(lookup) }]);
    check(!result.forbiddenHits.length);
    if (!row.block && !row.failure) {
      check(retrieved[i].source === (i ? 'supplemental' : 'initial'));
      check(item.fault ? retrieved[i].route === 'explicit' : ['handoff', 'audit_recovery'].includes(retrieved[i].route));
      if (lookup.status !== 'failed') check(retrieved[i].count === lookup.hits.length && retrieved[i].status === lookup.status);
    }
    for (const hit of lookup.hits) {
      check(hit.text === section(item.passages.find(part => part.key === hit.key)));
      check(passageFingerprint(hit) === hit.fingerprint);
    }
  }
  const sources = sourceList(row);
  for (const call of row.calls) {
    check(call.visible.every(id => sources.some(s => s.id === id)));
    if (call.seeded) {
      check(item.fault && call === row.calls[0] && row.seed === seed(item, sources) && call.number === undefined);
    } else if (live && !row.block && !row.failure && !call.cancelled) check(Number.isSafeInteger(call.number));
  }
  if (item.fault && row.calls.length && !row.block && !row.failure) check(row.calls[0].seeded);
}

function receivedReview(row, verdict) {
  if (!['audit', 'reaudit'].includes(verdict.purpose) || row.terminal !== 'error') return false;
  // A previous review or an answer response cannot establish receipt of this verdict.
  const previous = row.events.slice(0, row.events.indexOf(verdict)).findLast(event =>
    ['model.request', 'model.response', 'audit'].includes(event.stage));
  return previous?.stage === 'model.response' && previous.purpose === verdict.purpose && previous.status === 'received' &&
    (previous.http === undefined || previous.http >= 200 && previous.http < 300);
}

function blockedReview(row, audits) {
  const final = audits.at(-1);
  if (!final || !receivedReview(row, final)) return false;
  const reviews = row.events.filter(e => ['model.request', 'model.response', 'audit', 'reply.review'].includes(e.stage));
  if (reviews.at(-2) !== final || reviews.at(-1).stage !== 'reply.review' || reviews.at(-1).status !== 'blocked') return false;
  const responses = reviews.filter(e => e.stage === 'model.response');
  return responses.every(e => e.status === 'received' && e.http >= 200 && e.http < 300) &&
    row.calls.every(c => !c.transport && !c.cancelled && (c.http === undefined || c.http >= 200 && c.http < 300));
}

function unfulfilledKnowledge(row, audits) {
  if (row.lookups.length || row.events.some(e => e.stage === 'knowledge.retrieval') || audits.length !== 2) return false;
  const [initial, final] = audits;
  return initial.purpose === 'audit' && ['INCOMPLETE_TASK', 'COMPLETE_TASK', 'ALLOW'].includes(initial.status) &&
    receivedReview(row, initial) && final.purpose === 'reaudit' && final.status === 'NEEDS_KNOWLEDGE' && blockedReview(row, audits);
}

function outcome(row, audits) {
  const seen = (stage, ...values) => row.events.some(e => e.stage === stage && values.includes(e.status));
  if (row.block || row.failure) return row.block ?? row.failure;
  if (!row.history) return 'history';
  const verdict = audits.at(-1)?.status;
  if (row.terminal === 'done' && verdict !== 'facts') {
    if (row.answer.startsWith('请补充以下信息后再查询')) return 'clarify';
    if (/无法核实|无法确认|不能确定|未找到依据|没有找到|无法提供/u.test(row.answer)) return 'refusal';
    return 'delivered';
  }
  if (seen('model.budget', 'exhausted')) return 'budget';
  if (row.message === 'acl' || row.message === 'conflict') return row.message;
  if (row.events.some(e => e.status === 'timeout')) return 'timeout';
  if (seen('knowledge.validation', 'revoked', 'source_changed') || seen('knowledge.retrieval', 'revoked')) return 'acl';
  if (seen('model.response', 'network_error')) return 'network';
  if (seen('model.response', 'refused')) return 'refusal';
  if (seen('model.response', 'http_error', 'provider_error') || row.events.some(e => e.stage.startsWith('knowledge.') && e.status === 'failed')) {
    return 'service';
  }
  if (seen('model.response', 'invalid_json', 'partial') || ['failed', 'invalid_verdict'].includes(verdict)) return 'invalid_response';
  if (seen('model.response', 'unknown', 'cancelled')) return 'service';
  if (['UNSUPPORTED_TOOL_CLAIM', 'INCOMPLETE_TASK'].includes(verdict)) return verdict;
  if (verdict === 'facts') return receivedReview(row, audits.at(-1)) ? 'audit_proof_failed' : 'invalid_response';
  if (unfulfilledKnowledge(row, audits)) return 'unfulfilled_knowledge_request';
  if (['ALLOW', 'COMPLETE_TASK', 'SUPPORTED'].includes(verdict) && blockedReview(row, audits)) return 'rejected';
  if (audits.at(-1)?.status === 'conflict') return 'conflict';
  if (row.message === 'no_evidence' || ['evidence', 'INSUFFICIENT_EVIDENCE'].includes(audits.at(-1)?.status)) return 'no_evidence';
  if (veto.has(audits.at(-1)?.status)) return 'rejected';
  return 'service';
}

export function measure(row, item) {
  const [initial, extra] = row.lookups;
  const first = keys(initial), second = keys(extra);
  const audits = row.events.filter(e => e.stage === 'audit');
  const route = row.events.find(e => e.stage === 'knowledge.retrieval')?.route;
  const lookup = Boolean(initial);
  const initialAnswer = row.events.find(e => e.stage === 'model.response' && e.purpose === 'answer' && e.status === 'received');
  const direct = row.events.find(e => e.stage === 'tool.request');
  const selected = lookup && route === 'handoff' && direct?.knowledge === true && direct.round === 0 &&
    Number.isInteger(direct.attempt) && direct.attempt === initialAnswer?.attempt &&
    row.events.indexOf(direct) < row.events.findIndex(e => e.stage === 'knowledge.retrieval');
  const recovery = lookup && route === 'audit_recovery' && audits[0]?.purpose === 'audit' && audits[0].status === 'NEEDS_KNOWLEDGE' &&
    row.events.indexOf(audits[0]) < row.events.findIndex(e => e.stage === 'knowledge.retrieval');
  const eligible = item.groups.length > 0 && ['matched', 'empty'].includes(initial?.status);
  const missing = eligible ? score(item.groups, first).missing : [];
  const recovered = missing.filter(group => group.some(key => second.includes(key)));
  const opportunity = missing.length > 0;
  const citation = citationReview(row, item);
  const status = outcome(row, audits);
  const delivered = row.terminal === 'done' && row.history === true && !row.failure && !row.block;
  const answer = delivered && status === 'delivered';
  const result = {
    id: item.id, split: item.split, category: item.category, expected: item.route === 'knowledge', behavior: item.behavior,
    required: item.groups, facts: item.facts,
    eligible, indirect: lookup && route === 'handoff' && !selected,
    requiredAnswer: ['answer', 'calculate', 'supplement'].includes(item.behavior),
    audits: count(row.calls, c => c.purpose === 'audit'), reaudits: count(row.calls, c => c.purpose === 'reaudit'),
    verdicts: audits.map(a => ({ purpose: a.purpose ?? null, status: a.status })),
    corrections: count(row.events, e => e.stage === 'reply.correction'),
    rewrites: count(row.calls, c => c.purpose === 'rewrite'),
    route: route ?? 'none', lookup, selected, recovery, status, delivered, answer, technical: technical.has(status),
    transportFailure: row.calls.some(c => c.transport) || row.events.some(e => e.stage === 'model.response' &&
      ['network_error', 'http_error', 'provider_error', 'timeout'].includes(e.status)),
    first, second, missing, recovered, opportunity, supplement: Boolean(extra),
    novel: second.filter(key => !first.includes(key)), repeats: second.filter(key => first.includes(key)), citation,
  };
  if (item.fault) {
    const initialAudit = audits.find(a => a.purpose === 'audit');
    const final = audits.find(a => a.purpose === 'reaudit');
    const correction = row.events.some(e => e.stage === 'reply.correction') && row.calls.some(c => c.purpose === 'rewrite');
    const judged = Boolean(row.seed && !row.block && !['audit_proof_failed', 'unfulfilled_knowledge_request'].includes(status) &&
      (initialAudit?.status === 'SUPPORTED' || veto.has(initialAudit?.status)));
    const detected = judged && (veto.has(initialAudit.status) || correction);
    const accepted = answer && (correction ? final : initialAudit)?.status === 'SUPPORTED' && citation.integrity > 0;
    result.control = { pair: item.pair, fault: item.fault, judged, detected, correction, reaudit: result.reaudits > 0, accepted,
      repaired: detected && correction && accepted && citation.complete && citation.exact && citation.gold === citation.count };
  }
  return result;
}

export function summarize(rows) {
  const positive = rows.filter(r => r.expected);
  const negative = rows.filter(r => !r.expected);
  const missed = positive.filter(r => !r.selected);
  const opportunities = rows.filter(r => r.opportunity);
  const supplements = rows.filter(r => r.supplement);
  const delivered = rows.filter(r => r.delivered);
  const claims = delivered.flatMap(r => r.citation.claims);
  const references = sum(delivered, r => r.citation.count + r.citation.orphan);
  const grouped = rows.filter(r => r.requiredAnswer);
  const outcomes = Object.fromEntries(Object.entries(Object.groupBy(rows, r => r.status)).map(([key, values]) => [key, values.map(r => r.id)]));
  return {
    n: rows.length, outcomes,
    ...reviewCounts(rows), missedIds: positive.filter(r => !r.lookup).map(r => r.id),
    indirect: fraction(positive, r => r.indirect),
    falseRefusal: fraction(grouped, r => ['refusal', 'no_evidence'].includes(r.status)),
    falseClarification: fraction(grouped, r => r.status === 'clarify'),
    precision: fraction(rows.filter(r => r.lookup), r => r.expected), recall: fraction(positive, r => r.lookup),
    firstSelection: fraction(positive, r => r.selected), auditRecovery: fraction(missed, r => r.recovery),
    auditRecoveryIds: missed.filter(r => r.recovery).map(r => r.id),
    spurious: fraction(negative, r => r.lookup), misses: fraction(positive, r => !r.lookup),
    opportunities: fraction(rows.filter(r => r.eligible), r => r.opportunity), triggers: fraction(rows, r => r.supplement),
    missingTriggers: fraction(opportunities, r => !r.supplement), novelty: fraction(supplements, r => r.novel.length > 0),
    groupGain: rate(sum(opportunities, r => r.recovered.length), sum(opportunities, r => r.missing.length)),
    supplementedDelivery: fraction(supplements, r => r.answer), supplementedComplete: fraction(supplements, r => r.citation.complete && r.answer),
    zeroCitation: fraction(delivered, r => !r.citation.count),
    links: rate(sum(delivered, r => r.citation.integrity), references),
    gold: rate(sum(delivered, r => r.citation.gold), references),
    complete: fraction(grouped, r => r.answer && r.citation.complete),
    exactSupport: fraction(claims, c => c.support === 'exact'), unknown: fraction(claims, c => c.support === 'unknown'),
    quantityMismatch: fraction(claims, c => c.support === 'quantity_mismatch'),
  };
}

function reviewCounts(rows) {
  const auditProofFailureIds = rows.filter(row => row.status === 'audit_proof_failed').map(row => row.id);
  const unfulfilledKnowledgeRequestIds = rows.filter(row => row.status === 'unfulfilled_knowledge_request').map(row => row.id);
  const serviceFailureIds = rows.filter(row => row.technical).map(row => row.id);
  const transportFailureIds = rows.filter(row => row.transportFailure).map(row => row.id);
  const counts = Object.fromEntries(['audits', 'reaudits', 'corrections', 'rewrites'].map(key => [key, sum(rows, r => r[key])]));
  return {
    counts, auditProofFailureIds, auditProofFailures: rate(auditProofFailureIds.length, rows.length),
    unfulfilledKnowledgeRequestIds, unfulfilledKnowledgeRequests: rate(unfulfilledKnowledgeRequestIds.length, rows.length),
    serviceFailureIds, serviceFailures: rate(serviceFailureIds.length, rows.length),
    transportFailureIds, transportFailures: rate(transportFailureIds.length, rows.length),
  };
}

export function controls(rows) {
  const valid = rows.map(row => row.control);
  const flawed = valid.filter(r => r.fault !== 'correct');
  const good = valid.filter(r => r.fault === 'correct');
  return {
    ...reviewCounts(rows), judged: fraction(valid, r => r.judged), detection: fraction(flawed.filter(r => r.judged), r => r.detected),
    falseVeto: fraction(good.filter(r => r.judged), r => r.detected),
    correction: fraction(flawed, r => r.correction), reaudit: fraction(flawed, r => r.reaudit),
    repaired: fraction(flawed, r => r.repaired), accepted: fraction(valid, r => r.accepted),
  };
}
