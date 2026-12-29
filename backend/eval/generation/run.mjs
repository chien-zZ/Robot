import { Buffer } from 'node:buffer';
import {
  buildChatRequest, buildResponsesRequest, extractContentText, parseChatResponse, parseResponsesResponse,
} from '../../model-adapter.mjs';
import { DEFAULT_NON_STREAM_TIMEOUT_MS } from '../../model-pool.mjs';
import { reasoningWire } from '../../model-reasoning.mjs';
import { reviewEnvelopeFailure } from '../../reply-review.mjs';
import { digest } from '../rag/p2/catalog.mjs';
import { corpus, corpusHash, instructions, version } from './corpus.mjs';
import { score, summarize } from './score.mjs';

const invalid = reason => ({ status: 'invalid', reason });
const maxBytes = 1024 * 1024;

async function provider(injected) {
  const { configured, select } = await import('../rag/p2/provider.mjs');
  if (injected !== undefined) {
    const { fetch, settings } = injected;
    if (typeof fetch !== 'function') throw Error('缺少模拟传输');
    const { candidate } = select(settings);
    return { candidate, apiKey: 'synthetic-only', fetch, timeoutMs: injected.timeoutMs };
  }
  const { candidate, apiKey, secrets } = await configured();
  return { candidate, apiKey, secrets, fetch: globalThis.fetch };
}

function request({ candidate, apiKey, secrets = [] }, { question }) {
  const build = candidate.protocol === 'chat' ? buildChatRequest : buildResponsesRequest;
  const messages = [{ role: 'user', content: question }];
  const { path, body: payload } = build(candidate.model, instructions, messages);
  const { fields } = reasoningWire(candidate, path);
  const url = candidate.base + path;
  const body = JSON.stringify({ ...payload, ...fields });
  for (const key of [apiKey, ...secrets]) {
    if (body.includes(JSON.stringify(key).slice(1, -1)) || url.includes(key)) throw Error('派发前检查失败');
  }
  return { url, body };
}

function parse(protocol, packet) {
  const chat = protocol === 'chat';
  const result = chat ? parseChatResponse(packet) : parseResponsesResponse(packet);
  if (result.refused) return invalid('refused');
  const failure = reviewEnvelopeFailure(result);
  if (failure) return invalid(failure);
  if (chat && packet.choices[0].finish_reason !== 'stop') return invalid('invalid_envelope');
  const visible = chat ? extractContentText(result.rawMessage.content)
    : result.output.find(item => item.type === 'message').content.map(part => part.text).join('\n');
  // Do not let the adapter discard contradictory text around inline thought tags.
  if (visible.trim() !== result.text) return invalid('ambiguous_text');
  return result.text;
}

async function receive({ fetch, apiKey, candidate }, { url, body }, signal) {
  try {
    const response = await fetch(url, {
      method: 'POST', redirect: 'error', signal, body,
      headers: { authorization: 'Bearer ' + apiKey, 'content-type': 'application/json' },
    });
    if (signal.aborted || !response.ok) {
      await response.body?.cancel();
      return invalid('http_error');
    }
    if (!response.body) return invalid('empty_response');
    const chunks = [];
    let bytes = 0;
    const reader = response.body.getReader();
    const cancel = () => reader.cancel().catch(() => {});
    signal.addEventListener('abort', cancel, { once: true });
    try {
      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > maxBytes) {
          cancel();
          return invalid('response_too_large');
        }
        chunks.push(value);
      }
      signal.throwIfAborted();
    } finally {
      signal.removeEventListener('abort', cancel);
      reader.releaseLock();
    }
    try {
      const json = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
      return parse(candidate.protocol, JSON.parse(json));
    } catch {
      return invalid('invalid_envelope');
    }
  } catch (error) {
    return invalid(signal.aborted || error?.name === 'TimeoutError' ? 'timeout' : 'transport_error');
  }
}

async function prediction(connection, wire) {
  const controller = new AbortController();
  const deadline = Promise.withResolvers();
  const timer = setTimeout(() => {
    deadline.resolve(invalid('timeout'));
    controller.abort();
  }, connection.timeoutMs ?? DEFAULT_NON_STREAM_TIMEOUT_MS);
  try {
    return await Promise.race([receive(connection, wire, controller.signal), deadline.promise]);
  } finally {
    clearTimeout(timer);
  }
}

function validate(live, budget, negative, injected, total) {
  if (typeof live !== 'boolean' || typeof negative !== 'boolean') throw Error('模式无效');
  if (!live) {
    if (budget !== undefined || injected !== undefined) throw Error('未启用派发');
    return;
  }
  if (negative || !Number.isSafeInteger(budget) || budget < 1 || budget > total) throw Error('派发预算无效');
}

export async function runGeneration({ split = 'development', live = false, budget, negative = false } = {}, injected) {
  const tasks = corpus(split);
  validate(live, budget, negative, injected, tasks.length);
  const connection = live ? await provider(injected) : null;
  const requests = live ? tasks.slice(0, budget).map(task => request(connection, task)) : [];
  const simulated = !live || injected !== undefined;
  const rows = [];
  let used = 0;
  for (const task of tasks) {
    const { id, dimension, question } = task;
    const row = { id, dimension, inputHash: digest({ instructions, question }) };
    if (live && used >= budget) {
      rows.push({ ...row, status: 'skipped', reason: 'budget_exhausted' });
      continue;
    }
    let result;
    if (live) {
      const wire = requests[used];
      used++;
      result = await prediction(connection, wire);
    } else {
      result = negative ? task.negative : task.answer;
    }
    const outcome = typeof result === 'string' ? score(task, result) : result;
    rows.push({ ...row, ...outcome });
  }
  const summary = summarize(rows);
  const groups = Object.groupBy(rows, row => row.dimension);
  const byDimension = Object.fromEntries(Object.entries(groups).map(([key, group]) => [key, summarize(group)]));
  return {
    version, corpusHash, split, simulated,
    modelQualityMeasured: !simulated && summary.judged > 0,
    control: live ? (simulated ? 'injected' : null) : (negative ? 'negative' : 'positive'),
    protocol: connection?.candidate.protocol ?? null,
    candidateHash: connection ? digest(connection.candidate) : null,
    requests: { budget: budget ?? 0, used },
    summary, byDimension, rows,
  };
}
