import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { shellLog } from './console-listener.mjs';

const requests = new AsyncLocalStorage();

export function linkRequestTrace(traceId) {
  const request = requests.getStore();
  if (request) request.traceId = traceId;
}

export function withAccessLog(req, res, route, handle) {
  if (!route) return handle();
  const id = randomUUID();
  const started = performance.now();
  const request = {};
  const fields = `request_id=${id} method=${req.method} route=${route}`;
  res.setHeader('X-Request-ID', id);
  shellLog('INFO', 'HTTP', `开始请求 ${fields}`);

  function complete(event) {
    res.off('finish', finished);
    res.off('close', closed);
    const duration = Math.round(performance.now() - started);
    const status = res.headersSent ? res.statusCode : '-';
    const level = status >= 500 ? 'ERROR' : status >= 400 || event === '请求中断' ? 'WARN' : 'INFO';
    const trace = request.traceId ? ` trace_id=${request.traceId}` : '';
    shellLog(level, 'HTTP', `${event} ${fields} status=${status} duration_ms=${duration}${trace}`);
  }

  const finished = () => complete('完成请求');
  const closed = () => complete('请求中断');
  res.once('finish', finished);
  res.once('close', closed);
  return requests.run(request, handle);
}
