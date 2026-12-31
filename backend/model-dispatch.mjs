import { hash } from 'node:crypto';
import { modelPost } from './agent-trace.mjs';
import { upstreamStream } from './web-stream.mjs';
import {
  buildChatRequest, buildResponsesRequest, functionToolsOnly, parseChatResponse, parseResponsesResponse,
  offeredFunctionNames, upstreamErrorPayload, UpstreamFailoverError,
} from './model-adapter.mjs';
import { DEFAULT_NON_STREAM_TIMEOUT_MS, executeWithPool, isFailoverHttpStatus, modelRoleForPurpose, modelRoute } from './model-pool.mjs';
import { reasoningWire, requestsChatUsage } from './model-reasoning.mjs';
import { modelExecution, modelPurposeStage } from './model-execution.mjs';
import { withProgress } from './web-progress.mjs';
import { validToolSummary } from './tool-closeout.mjs';

const protocolFallbackStatus = new Set([400, 404, 405, 422]);
export const structuredTravelPurpose = purpose => purpose === 'travel_plan' || purpose === 'web_intent';

// A probe sends one synthetic POST. No agent graph, tool loop, protocol retry or turn budget.
export async function probeCandidate(candidate, probeRole, instructions, validateEvidence, onModelExecution) {
  const purpose = 'connection_test';
  const pools = probeRole === 'review' ? { reviewPool: [candidate] } : { pool: [candidate] };
  const route = modelRoute({ purpose, probeRole, ...pools });
  const post = candidatePoster({ ...route, secrets: [candidate.apiKey], onModelExecution });
  const result = await executeWithPool({
    ...route, maxAttempts: 1,
    runCandidate(selected, context) {
      const build = selected.protocol === 'responses' ? buildResponsesRequest : buildChatRequest;
      const request = build(selected.model, instructions, [{ role: 'user', content: '连接测试，请回复 OK' }]);
      return post(selected, request.path, request.body, purpose, context, { validateEvidence });
    },
  });
  const { parsed } = result;
  if (!result.response.ok || !parsed?.text || parsed.refused || parsed.toolCalls.length || parsed.invalidToolCalls ||
      (parsed.protocol === 'responses' && parsed.finishReason !== 'completed')) throw Error('模型连接测试失败');
}

async function validateModelInputs(assertMcpEvidence, validateEvidence, session, signal) {
  if (assertMcpEvidence) await assertMcpEvidence();
  if (validateEvidence) await validateEvidence(signal);
  if (session?.assertHistory) await session.assertHistory();
}

export function candidatePoster({
  role, pool, acceptsCandidate, secrets, session, takeModelCall, runTravelModelAttempt, turn, assertAccess, assertMcpEvidence,
  onModelExecution, onModelRequestDigest, onModelOperations,
}) {
  function postCandidate(candidate, path, data, purpose, attemptCtx, { stream = false, validateEvidence, protocolFallback } = {}) {
    attemptCtx.signal.throwIfAborted();
    const expectedRole = modelRoleForPurpose(purpose, role);
    if (role !== undefined && role !== expectedRole) throw Error('模型请求用途与候选角色不符');
    const allowed = acceptsCandidate ? acceptsCandidate(candidate) : !pool || pool.includes(candidate) && candidate.enabled !== false;
    if (!allowed || (pool || acceptsCandidate) && data.model !== candidate.model) throw Error('模型不属于当前候选池');
    const decision = role === 'review' || purpose === 'task_intent' || purpose === 'completion_check';
    if (decision && (stream || data.stream || data.tools?.length || data.previous_response_id || data.conversation)) {
      throw Error('审核请求不能使用流式输出、工具或历史会话');
    }
    if (!functionToolsOnly(data)) throw Error('仅支持函数工具');
    const send = () => sendCandidate(candidate, path, data, purpose, { ...attemptCtx, protocolFallback }, stream, validateEvidence);
    // The checklist wraps the whole assessment, including proof validation, in its own generation step.
    const kind = modelPurposeStage(purpose);
    if (!turn?.progress || purpose === 'completion_check' || kind !== 'generation') return send();
    return withProgress(turn.progress, kind, attemptCtx.signal, send, result => {
      const { parsed } = result;
      if (purpose === 'tool_summary') return validToolSummary(parsed) ? 'completed' : 'failed';
      if (!parsed || parsed.refused || parsed.invalidToolCalls ||
          (parsed.protocol === 'responses' ? parsed.finishReason !== 'completed' : parsed.finishReason === 'length')) return 'failed';
      return 'completed';
    });
  }

  async function sendCandidate(candidate, path, data, purpose, attemptCtx, stream, validateEvidence) {
    if (assertAccess) await assertAccess();
    attemptCtx.signal.throwIfAborted();
    const wire = reasoningWire(candidate, path);
    const chatUsage = stream && path === '/chat/completions' && requestsChatUsage(candidate.base);
    const wireBody = { ...data, ...wire.fields, ...(stream && { stream: true }),
      ...(chatUsage && { stream_options: { include_usage: true } }) };
    const body = JSON.stringify(wireBody);
    const travelAttempt = structuredTravelPurpose(purpose) && runTravelModelAttempt;
    const submit = (hookSignal = attemptCtx.signal) => {
      const signal = hookSignal === attemptCtx.signal ? hookSignal : AbortSignal.any([attemptCtx.signal, hookSignal]);
      signal.throwIfAborted();
      const execution = modelExecution(wire, candidate.base, { model: candidate.model });
      const persisted = !travelAttempt && purpose !== 'connection_test' && takeModelCall(purpose);
      const send = async taskSignal => {
        if (persisted && session?.assertHistory) await session.assertHistory();
        const activeSignal = taskSignal instanceof AbortSignal ? AbortSignal.any([signal, taskSignal]) : signal;
        activeSignal.throwIfAborted();
        return dispatch(candidate, path, wireBody, body, purpose, { ...attemptCtx, signal: activeSignal }, stream, wire, execution);
      };
      return persisted ? Promise.resolve(persisted).then(send) : send();
    };
    await validateModelInputs(assertMcpEvidence, validateEvidence, session, attemptCtx.signal);
    return travelAttempt
      ? travelAttempt(submit, attemptCtx.signal, Math.max(attemptCtx.ttftTimeoutMs, DEFAULT_NON_STREAM_TIMEOUT_MS))
      : submit();
  }

  async function dispatch(candidate, path, wireBody, body, purpose, attemptCtx, stream, wire, execution) {
    // A later frame can invalidate the entire tool decision. Keep TTFT on receipt of each stream's first output.
    const deferred = stream && wireBody.tools?.length && turn?.delta ? [] : null;
    let invalidStreamTools = false;
    const response = await modelPost(path, wireBody, purpose, async () => {
      onModelRequestDigest?.(path, purpose, hash('sha256', body));
      const res = await fetch(candidate.base + path, {
        method: 'POST', redirect: 'error', signal: attemptCtx.signal,
        headers: {
          'Content-Type': 'application/json',
          ...(candidate.apiKey && { Authorization: 'Bearer ' + candidate.apiKey }),
        },
        body,
      });
      if (!res.ok) return res;
      if (stream) {
        return upstreamStream(res, path, turn, {
          deferred,
          onInvalidTools: () => { invalidStreamTools = true; },
          ttftTimeoutMs: attemptCtx.ttftTimeoutMs,
          idleTimeoutMs: attemptCtx.idleTimeoutMs,
          firstOutput: execution.firstOutput,
          noteThought: execution.noteThought,
          observe: execution.observe,
          keepReasoning: wire.deepSeekChat,
          onConnected: () => { attemptCtx.clearTtft(); attemptCtx.pin(); },
        });
      }
      // Headers alone cannot establish that a non-streaming candidate returned a response body.
      return res;
    }, secrets, { role, candidateId: candidate.id, protocol: path === '/responses' ? 'responses' : 'chat', protocolFallback: attemptCtx.protocolFallback,
      captureBody: false,
      execution, onModelExecution, signal: attemptCtx.signal });
    if (!response.ok) {
      if (isFailoverHttpStatus(response.status)) {
        response.body?.cancel?.().catch(() => {});
        throw new UpstreamFailoverError('模型请求失败 HTTP ' + response.status, {
          code: 'http_' + response.status,
          status: response.status,
          retryAfter: response.headers?.get('retry-after'),
          hasOutput: false,
        });
      }
      attemptCtx.clearTtft();
      attemptCtx.pin();
      if (structuredTravelPurpose(purpose)) {
        const protocolError = path === '/responses' && protocolFallbackStatus.has(response.status)
          ? await response.json().catch(() => ({})) : {};
        return { response, parsed: null, protocolError };
      }
      return { response, parsed: null };
    }
    let raw;
    try { raw = await response.json(); }
    catch (error) {
      if (role === 'review' && error instanceof SyntaxError) attemptCtx.pin();
      if (stream || session.pinned || error?.name === 'UpstreamFailoverError' || error?.name === 'TimeoutError' ||
          error?.name === 'AbortError' || error?.status === 422) throw error;
      throw new UpstreamFailoverError('上游响应格式异常', { code: 'invalid_json', hasOutput: false, cause: error });
    } finally {
      // modelPost has now associated the execution with its POST, even if reading the stream failed.
      if (invalidStreamTools) onModelOperations?.(true);
    }
    if (!stream) attemptCtx.clearTtft();
    // A malformed verdict must never turn into a request for a different judge.
    if (role === 'review' && (raw?.output?.length || raw?.choices?.length || !upstreamErrorPayload(raw))) attemptCtx.pin();
    const parsed = path === '/responses' ? parseResponsesResponse(raw) : parseChatResponse(raw);
    if (onModelOperations && !invalidStreamTools) {
      const offered = offeredFunctionNames(parsed.protocol, wireBody);
      onModelOperations(parsed.invalidToolCalls || parsed.toolCalls.some(call => !offered.includes(call.name)));
    }
    await assertAccess?.();
    if (deferred && !parsed.refused && !parsed.invalidToolCalls && !parsed.invalidDecision && !parsed.taskProposal && !parsed.toolCalls.length &&
        (parsed.protocol === 'chat' ? ['stop', 'length'].includes(parsed.finishReason) : parsed.finishReason === 'completed')) {
      for (const part of deferred) turn.delta(part);
    }
    if (role === 'generation' && !parsed.refused) session.effectiveProtocol = parsed.protocol;
    return { response, parsed };
  }
  return postCandidate;
}
