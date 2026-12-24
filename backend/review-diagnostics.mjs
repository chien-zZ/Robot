import { diagnose, record } from './agent-trace.mjs';
import { UpstreamFailoverError } from './model-adapter.mjs';

export class InvalidReview extends Error {
  constructor(field, reason, measures) {
    super(reason === 'refused' ? '模型回复被安全策略拦截' : '审核判定格式无效');
    this.diagnostic = { field, reason, ...measures };
  }
}

const isRejection = status => Number.isInteger(status) && status >= 400 && status <= 599;
const responseFailures = new Set(['invalid_json', 'malformed_envelope', 'upstream_error_payload']);

function reviewFailureDetail(error, purpose, signal) {
  const validation = error instanceof InvalidReview ? error : error?.cause;
  if (validation instanceof InvalidReview) return validation.diagnostic;

  const kind = signal?.aborted ? signal.reason?.name : error?.name;
  if (kind === 'TimeoutError') return { reason: 'timeout' };
  if (kind === 'AbortError') return { reason: 'cancelled' };
  const http = error instanceof UpstreamFailoverError ? error.status : error?.upstreamHttp;
  if (isRejection(http)) return { reason: 'http_error', http };
  if (purpose === 'audit' || purpose === 'reaudit') {
    if (error instanceof UpstreamFailoverError && responseFailures.has(error.code)) return { field: 'response', reason: error.code };
    if (error instanceof SyntaxError) return { field: 'response', reason: 'invalid_json' };
  }
  return { reason: isRejection(error?.status) ? 'local_validation' : 'service_error' };
}

export function recordReviewFailure(error, purpose, signal, rethrow = false) {
  const detail = reviewFailureDetail(error, purpose, signal);
  if (rethrow) diagnose('audit', 'failed', { ...detail, purpose });
  else record('audit', 'failed', {}, undefined, { ...detail, purpose });
}
