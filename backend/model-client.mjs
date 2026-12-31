import { buildChatRequest, buildResponsesRequest } from './model-adapter.mjs';
import {
  executeWithPool,
} from './model-pool.mjs';
import { candidatePoster, structuredTravelPurpose } from './model-dispatch.mjs';
import { reviewCompletionText } from './reply-review.mjs';
import { validToolSummary } from './tool-closeout.mjs';
import { answerLimit } from './model-adapter.mjs';

const chatOnly = /only supports? (?:the )?chat|responses.{0,50}(?:not supported|unsupported)|(?:unsupported|does not support).{0,50}responses/iu;
const protocolFallbackStatus = new Set([400, 404, 405, 422]);

export function createPoolClient({ pool, secrets, session, signal, cooldown, now, ...dispatch }) {
  const postCandidate = candidatePoster({ secrets, session, ...dispatch });
  return {
    role: dispatch.role,
    session,
    postCandidate,
    select(runCandidate, { stream = false, signal: requestSignal = signal, maxAttempts }) {
      requestSignal.throwIfAborted();
      if (session.pinned && !pool.some(c => c.id === session.candidate?.id)) return Promise.resolve(null);
      if (!pool.length) return Promise.resolve(null);
      return executeWithPool({ pool, session, parentSignal: requestSignal, cooldown, now, stream, runCandidate, maxAttempts });
    },
    postPinned(candidate, path, body, purpose, { stream = false, signal: requestSignal = signal, protocolFallback, validateEvidence } = {}) {
      requestSignal.throwIfAborted();
      return executeWithPool({
        pool: [candidate], session, parentSignal: requestSignal, cooldown, now, stream,
        runCandidate: (c, attemptCtx) => postCandidate(c, path, body, purpose, attemptCtx, { stream, protocolFallback, validateEvidence }),
      });
    },
  };
}

export async function runPlainCompletion(client, system, messages, purpose, { turn, signal, validateEvidence, protocol }) {
  const { runResponseAgent } = await import('./response-agent.mjs');
  const stream = Boolean(turn && ['knowledge_answer', 'answer', 'rewrite'].includes(purpose));
  const postOptions = { stream, validateEvidence };
  return runResponseAgent({
    messages,
    signal,
    generate: () => client.select(async (candidate, attemptCtx) => {
      let result;
      const repair = purpose === 'rewrite' || purpose === 'completion_repair';
      const effective = repair ? client.session.effectiveProtocol ?? protocol : protocol;
      if ((effective ?? candidate.protocol) === 'responses') {
        const req = buildResponsesRequest(candidate.model, system, messages);
        result = await client.postCandidate(candidate, req.path, req.body, purpose, attemptCtx, postOptions);
        if (!protocol && !repair && purpose !== 'connection_test' &&
            !result.response.ok && protocolFallbackStatus.has(result.response.status)) {
          const details = result.protocolError ?? await result.response.json().catch(() => ({}));
          const err = [details.error?.code, details.error?.param, details.error?.message].join(' ');
          if ([404, 405].includes(result.response.status) || chatOnly.test(err)) {
            const fallback = buildChatRequest(candidate.model, system, messages);
            result = await client.postCandidate(candidate, fallback.path, fallback.body, purpose, attemptCtx, {
              ...postOptions, protocolFallback: true,
            });
          }
        }
      } else {
        const req = buildChatRequest(candidate.model, system, messages);
        result = await client.postCandidate(candidate, req.path, req.body, purpose, attemptCtx, postOptions);
      }
      if (!result.response.ok) throw Object.assign(Error('模型请求失败 HTTP ' + result.response.status), { upstreamHttp: result.response.status });
      if (client.role === 'review') return reviewCompletionText(result.parsed, turn);
      if (result.parsed.refused) {
        turn?.block?.();
        throw Error('模型回复被安全策略拦截');
      }
      if ((protocol || repair || purpose === 'mcp_responsibility') && (result.parsed.invalidDecision || !validToolSummary(result.parsed))) {
        if (purpose === 'mcp_responsibility') throw Error('服务职责格式无效');
        throw Error(protocol ? '知识库模型回复格式无效' : '修正稿格式无效');
      }
      if (result.parsed.protocol === 'responses' && result.parsed.finishReason !== 'completed') {
        throw Error('模型回答未完成');
      }
      if (structuredTravelPurpose(purpose) && (result.parsed.toolCalls.length || result.parsed.text.length > answerLimit ||
          result.parsed.output?.some(({ type }) => !['message', 'reasoning'].includes(type)) ||
          result.parsed.finishReason !== (result.parsed.protocol === 'chat' ? 'stop' : 'completed'))) {
        throw Error(purpose === 'travel_plan' ? '差旅计划回复格式无效' : '网页意图回复格式无效');
      }
      if (result.parsed.invalidToolCalls || result.parsed.toolCalls.length || result.parsed.taskProposal) throw Error('模型回复含未提供的工具调用');
      if (!result.parsed.text) throw Error('模型回复为空');
      return result.parsed.text.slice(0, answerLimit);
    }, { stream }),
  });
}
