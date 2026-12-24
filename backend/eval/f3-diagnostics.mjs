import { count } from '../model-execution.mjs';

const chatFields = [
  'model', 'messages', 'tools', 'tool_choice', 'parallel_tool_calls', 'stream', 'stream_options',
  'reasoning_effort', 'thinking', 'response_format', 'max_tokens', 'max_completion_tokens',
];
const rejectionCodes = [
  'invalid_request_error', 'invalid_parameter', 'invalid_value', 'unknown_parameter', 'unsupported_parameter',
  'missing_required_parameter', 'unsupported_value', 'unsupported_model',
];

export const chatRequestFields = body => chatFields.filter(field => Object.hasOwn(body, field));
export const reportedChatFields = fields => Array.isArray(fields) ? chatFields.filter(field => fields.includes(field)) : null;

export function chatRejection(error) {
  return {
    code: rejectionCodes.includes(error?.code) ? error.code : null,
    param: chatFields.includes(error?.param) ? error.param : null,
  };
}

const recoverySignals = new WeakMap();

export function startRecoveryPost(post, turn, signal) {
  if (!turn || !signal || !Number.isFinite(turn.deadline)) return;
  post.recoveryTiming = { turnRemainingMs: Math.max(0, Math.floor(turn.deadline - performance.now())) };
  recoverySignals.set(post, { turn: turn.signal, dispatch: signal });
}

export function finishRecoveryPost(post, status) {
  const signals = recoverySignals.get(post);
  if (!signals) return;
  recoverySignals.delete(post);
  if (status !== 'timeout') return;
  const { turn, dispatch } = signals;
  const turnTimedOut = turn?.aborted && turn.reason?.name === 'TimeoutError' && dispatch.aborted && dispatch.reason === turn.reason;
  post.recoveryTiming.timeoutSource = turnTimedOut ? 'turn_signal' : 'unattributed';
}

export function reportedRecoveryTiming(timing) {
  if (!timing) return null;
  return {
    turnRemainingMs: count(timing.turnRemainingMs) ? timing.turnRemainingMs : null,
    timeoutSource: ['turn_signal', 'unattributed'].includes(timing.timeoutSource) ? timing.timeoutSource : null,
  };
}
