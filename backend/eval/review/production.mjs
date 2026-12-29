import { isDeepStrictEqual } from 'node:util';
import { checkProgram, matchesReview, reviewDraft, reviewFailure } from '../../audit-tasks.mjs';
import { createCooldownStore, createModelSelection, executeWithPool } from '../../model-pool.mjs';
import { parseChatResponse, parseResponsesResponse, buildChatRequest, buildResponsesRequest } from '../../model-adapter.mjs';
import { modelExecution } from '../../model-execution.mjs';
import { modelBudget } from '../../model-budget.mjs';
import { reviewCompletionText } from '../../reply-review.mjs';
import { canRevise, repairMaterial, repairRule } from '../../review-session.mjs';
import { webAnswer } from '../../web-answer.mjs';
import { validToolSummary } from '../../tool-closeout.mjs';
import { digest } from '../rag/p2/catalog.mjs';
import { freeze } from './index.mjs';

// Only an in-process transport can supply envelopes. Never construct a live endpoint or borrow a service session.
function isolatedTransport(protocol, dispatch, signal, tools) {
  const candidate = { id: 'simulated', model: 'synthetic', base: 'https://isolated.invalid', protocol };
  const select = createModelSelection({ pool: [candidate] }, { cooldown: createCooldownStore(), reviewCooldown: createCooldownStore() });
  const budget = modelBudget();
  const attempts = [];
  const run = (purpose, work) => executeWithPool({ ...select(purpose), parentSignal: signal, runCandidate: work });
  async function post(candidate, path, request, purpose, ctx) {
    const selected = select(purpose);
    if (!selected.acceptsCandidate(candidate)) throw Error('候选不属于本次隔离运行');
    const body = structuredClone(request);
    if (body.tools) body.tools = body.tools.filter(item => tools.includes((item.function ?? item).name));
    ctx.signal.throwIfAborted();
    budget.take(purpose);
    const row = { role: selected.role, purpose, ms: null, costUsd: null };
    attempts.push(row);
    const metric = modelExecution({}, candidate.base, { model: candidate.model });
    try {
      const raw = await dispatch(freeze({ path, body, purpose }), { signal: ctx.signal });
      metric.observe(raw, true);
      ctx.signal.throwIfAborted();
      const parsed = protocol === 'chat' ? parseChatResponse(raw) : parseResponsesResponse(raw);
      if (parsed.toolCalls.some(call => !tools.includes(call.name))) throw Error('隔离模式不允许该工具');
      return { response: { ok: true }, parsed };
    } finally {
      const { ms, costUsd } = metric.snapshot();
      Object.assign(row, { ms, costUsd });
    }
  }
  const client = {
    select: work => run('answer', work),
    postCandidate: post,
    postPinned: (candidate, path, body, purpose) => run(purpose, (selected, ctx) => post(selected, path, body, purpose, ctx)),
  };
  async function complete(content, instructions, purpose) {
    const build = protocol === 'chat' ? buildChatRequest : buildResponsesRequest;
    const { path, body } = build(candidate.model, instructions, [{ role: 'user', content }]);
    const { parsed } = await run(purpose, (selected, ctx) => post(selected, path, body, purpose, ctx));
    if (purpose !== 'rewrite') return reviewCompletionText(parsed);
    if (!validToolSummary(parsed) || parsed.invalidDecision) throw Error('修复稿无效');
    return parsed.text;
  }
  return { client, complete, attempts, budget, signal };
}

async function generate(source, transport) {
  const { client, signal, budget } = transport;
  const { question, history, rules, receipts: expected, tools, ...binding } = source;
  if (tools?.length !== 1 || tools[0] !== 'calculate' || !expected.length || expected.some(row => row.tool !== 'calculate')) {
    throw Error('当前仅支持固定的计算工具');
  }
  const receipts = [];
  const draft = await webAnswer(client, [...history, { role: 'user', content: question }], rules, {
    signal, turn: {}, generationBudget: budget,
    onLocalResult(result, subjects, args) {
      if (!result.ok) throw Error('计算失败');
      const row = expected[receipts.length];
      if (!row || !isDeepStrictEqual(row.args, args)) throw Error('实际调用与固定回执不符');
      receipts.push({ ...row, result: result.data });
    },
  });
  if (!draft || receipts.length !== expected.length) throw Error('未完成固定工具调用');
  return freeze({ ...binding, question, history, rules, draft, receipts });
}

export async function productionProgram({ source, evidence, authorized }) {
  if (authorized !== true) return { result: { decision: 'error', reason: 'unauthorized' } };
  if (!isDeepStrictEqual(evidence, source.evidence)) return { result: { decision: 'error', reason: 'stale_binding' } };
  return { result: checkProgram(source) };
}

async function observe(source, transport, mode) {
  const { signal, complete, attempts, budget } = transport;
  let material = await generate(source, transport);
  let review = await reviewDraft(material, { mode, signal, complete });
  let repairs = 0;
  if (mode === 'enforce' && canRevise(review, material) && budget.canRepair() && budget.canReview(1)) {
    const draft = await complete(JSON.stringify(repairMaterial(material, review)), [material.rules, repairRule].join('\n'), 'rewrite');
    material = freeze({ ...material, draft, round: 1 });
    repairs++;
    review = await reviewDraft(material, { mode, signal, complete });
  }
  signal.throwIfAborted();
  const allowed = checkProgram(material).decision === 'pass';
  const accepted = allowed && (mode !== 'enforce' || matchesReview(review, material));
  return {
    attempts, effects: 'none',
    result: { decision: review.decision, reason: review.reason, simulated: true, repairs, accepted, review, draftHash: digest(material.draft) },
  };
}

async function measured(transport, work) {
  try { return await work(transport); }
  catch (error) {
    transport.signal.throwIfAborted();
    return {
      result: { decision: 'error', reason: reviewFailure(error, transport.signal), accepted: false,
        repairs: Number(Boolean(transport.budget.taskUsage().repaired)) },
      attempts: transport.attempts,
    };
  }
}

export function productionAdapters({ dispatch, protocol = 'chat', retrieval } = {}) {
  if (typeof dispatch !== 'function' || !['chat', 'responses'].includes(protocol)) throw Error('需要注入合成模型响应');
  const isolated = (source, signal) => isolatedTransport(protocol, dispatch, signal, source.tools ?? []);
  return {
    program: productionProgram,
    async generation(source, { signal }) {
      return measured(isolated(source, signal), async transport => ({
        result: await generate(source, transport), attempts: transport.attempts,
      }));
    },
    async semantic(source, { signal, mode }) {
      const { complete, attempts } = isolated(source, signal);
      return { result: await reviewDraft(source, { signal, mode, complete }), attempts };
    },
    end_to_end: (source, { signal, mode }) => measured(isolated(source, signal), transport => observe(source, transport, mode)),
    ...(retrieval && { retrieval }),
  };
}
