import { modelPost } from './agent-trace.mjs';
import { upstreamStream } from './web-stream.mjs';
import { completedSearchCall, isSearchCall, parseChatResponse, parseResponsesResponse, UpstreamFailoverError } from './model-adapter.mjs';
import { DEFAULT_NON_STREAM_TIMEOUT_MS, isFailoverHttpStatus } from './model-pool.mjs';
import { reasoningWire, requestsChatUsage } from './model-reasoning.mjs';
import { modelExecution } from './model-execution.mjs';
import { progressFailure, withProgress } from './web-progress.mjs';
import { validToolSummary } from './tool-closeout.mjs';
import { toolFailureReason } from './tool-result.mjs';

const protocolFallbackStatus = new Set([400, 404, 405, 422]);
export const structuredTravelPurpose = purpose => purpose === 'travel_plan' || purpose === 'web_intent';

export function candidatePoster({
  secrets, session, takeModelCall, runTravelModelAttempt, turn, assertAccess, assertMcpEvidence, onModelExecution,
}) {
  function postCandidate(candidate, path, data, purpose, attemptCtx, { stream = false, validateEvidence, protocolFallback } = {}) {
    attemptCtx.signal.throwIfAborted();
    const send = () => sendCandidate(candidate, path, data, purpose, { ...attemptCtx, protocolFallback }, stream, validateEvidence);
    const kind = purpose === 'search_supplement' ? 'search'
      : ['answer', 'tool_summary', 'knowledge_answer', 'rewrite', 'completion_repair'].includes(purpose) ? 'generation' : null;
    if (!kind || !turn?.progress) return send();
    return withProgress(turn.progress, kind, attemptCtx.signal, send, result => {
      const { parsed } = result;
      if (purpose === 'tool_summary') return validToolSummary(parsed) ? 'completed' : 'failed';
      if (!parsed || parsed.refused || parsed.invalidToolCalls ||
          (parsed.protocol === 'responses' ? parsed.finishReason !== 'completed' : parsed.finishReason === 'length')) return 'failed';
      if (kind === 'search') {
        const calls = parsed.output?.filter(isSearchCall);
        if (!calls?.length || !calls.every(completedSearchCall)) return 'failed';
      }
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
    const progress = purpose === 'answer' && path === '/responses' ? searchProgress(turn?.progress) : undefined;
    const body = JSON.stringify(wireBody);
    const travelAttempt = structuredTravelPurpose(purpose) && runTravelModelAttempt;
    const submit = (hookSignal = attemptCtx.signal) => {
      const signal = hookSignal === attemptCtx.signal ? hookSignal : AbortSignal.any([attemptCtx.signal, hookSignal]);
      signal.throwIfAborted();
      const execution = modelExecution(wire, candidate.base, { model: candidate.model });
      const persisted = !travelAttempt && takeModelCall(purpose);
      const send = taskSignal => {
        const activeSignal = taskSignal instanceof AbortSignal ? AbortSignal.any([signal, taskSignal]) : signal;
        activeSignal.throwIfAborted();
        return dispatch(candidate, path, wireBody, body, purpose, { ...attemptCtx, signal: activeSignal }, stream, wire, execution, progress);
      };
      return persisted ? Promise.resolve(persisted).then(send) : send();
    };
    try {
      if (assertMcpEvidence) await assertMcpEvidence();
      if (validateEvidence) await validateEvidence(attemptCtx.signal);
      const result = travelAttempt
        ? await travelAttempt(submit, attemptCtx.signal, Math.max(attemptCtx.ttftTimeoutMs, DEFAULT_NON_STREAM_TIMEOUT_MS))
        : await submit();
      await progress?.finish(result.parsed?.output, result.parsed?.refused ? 'failed' : 'completed');
      return result;
    } catch (error) {
      await progress?.finish(undefined, progressFailure(attemptCtx.signal, error), toolFailureReason(error));
      throw error;
    }
  }

  async function dispatch(candidate, path, wireBody, body, purpose, attemptCtx, stream, wire, execution, progress) {
    const response = await modelPost(path, wireBody, purpose, async () => {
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
        let searched = false;
        const answerTurn = turn && purpose === 'answer' && path === '/responses'
          ? { ...turn, get preparing() { return searched || turn.preparing; } } : turn;
        return upstreamStream(res, path, answerTurn, {
          ttftTimeoutMs: attemptCtx.ttftTimeoutMs,
          idleTimeoutMs: attemptCtx.idleTimeoutMs,
          firstOutput: execution.firstOutput,
          noteThought: execution.noteThought,
          observe: execution.observe,
          keepReasoning: wire.deepSeekChat,
          onSearch: event => { searched = true; progress?.observe(event); },
          onConnected: () => { attemptCtx.clearTtft(); attemptCtx.pin(); },
        });
      }
      attemptCtx.clearTtft();
      return res;
    }, secrets, { candidateId: candidate.id, protocol: path === '/responses' ? 'responses' : 'chat', protocolFallback: attemptCtx.protocolFallback,
      captureBody: !structuredTravelPurpose(purpose) && !purpose.startsWith('completion_'),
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
      if (stream || session.pinned || error?.name === 'UpstreamFailoverError' || error?.name === 'TimeoutError' ||
          error?.name === 'AbortError' || error?.status === 422) throw error;
      throw new UpstreamFailoverError('上游响应格式异常', { code: 'invalid_json', hasOutput: false, cause: error });
    }
    const parsed = path === '/responses' ? parseResponsesResponse(raw) : parseChatResponse(raw);
    await assertAccess?.();
    return { response, parsed };
  }
  return postCandidate;
}

function searchProgress(progress) {
  if (!progress) return;
  const steps = new Map();
  const indexes = new Map();
  function key(id, index) {
    if (id === undefined && index === undefined) return;
    const known = indexes.get(index);
    if (known !== undefined) return known;
    const value = id ?? index;
    if (index !== undefined) indexes.set(index, value);
    return value;
  }
  return {
    observe(event) {
      const id = key(event.item_id ?? event.item?.id, event.output_index);
      if (id === undefined) return;
      const running = steps.get(id);
      const step = running ?? progress.begin('search');
      steps.set(id, step);
      if (event.type === 'response.web_search_call.completed' || event.item?.status === 'completed') {
        step?.finish('completed', Boolean(running));
      } else if (event.item?.status === 'failed') step?.finish('failed', Boolean(running), 'unavailable');
    },
    async finish(output = [], fallback, reason = 'unavailable') {
      for (const [index, item] of output.entries()) {
        if (!isSearchCall(item)) continue;
        const id = steps.has(item.id) ? item.id : key(item.id, index);
        const running = steps.get(id);
        const step = running ?? progress.begin('search');
        steps.set(id, step);
        const status = completedSearchCall(item) ? 'completed' : 'failed';
        await step?.finish(status, Boolean(running), reason);
      }
      for (const step of steps.values()) await step?.finish(fallback === 'completed' ? 'failed' : fallback, true, reason);
    },
  };
}
