import { Agent, request } from 'node:https';
import { Readable } from 'node:stream';
import { getCallSites, isDeepStrictEqual } from 'node:util';
import { hash, randomUUID } from 'node:crypto';
import { functionToolsOnly } from '../../../model-adapter.mjs';
import { traceId } from '../../../agent-trace.mjs';
import { responder } from '../../../reply.mjs';
import { httpToken, modelKey } from '../../../tests/web-lifecycle-fixture.mjs';
import { packet } from '../../../tests/knowledge-handoff-fixture.mjs';
import { adminLogin } from '../../../tests/account-fixtures.mjs';
import { calculatorTools } from '../../../calculator.mjs';
import { timeToolName, knowledgeToolName } from '../../../assistant-tools.mjs';
import { reminderTools } from '../../../reminders.mjs';
import { taskContinuationName, taskPlanName } from '../../../task-plan.mjs';
import { seed } from './catalog.mjs';
import { consumeValidation, inspectMaterial, sourceList, stop } from './evidence.mjs';

const dispatchFile = new URL('../../../model-dispatch.mjs', import.meta.url).href;
const traceFile = new URL('../../../agent-trace.mjs', import.meta.url).href;
const loginFile = new URL('../../../tests/account-fixtures.mjs', import.meta.url).href;
const fixtureFile = new URL('../../../tests/web-lifecycle-fixture.mjs', import.meta.url).href;
const active = new WeakMap();

// Correlate trace metadata with the one-shot observer on the actual, isolated dispatch.
export function noteRequest(row, detail, payload) {
  const scope = active.get(row);
  if (!scope || scope.trace !== traceId()) return;
  const digest = payload === undefined ? undefined : hash('sha256', JSON.stringify(payload));
  scope.request = { attempt: detail.attempt, path: detail.path, purpose: detail.purpose, digest };
}

function claim(ctx, sites, options, path) {
  const scope = active.get(ctx.row);
  if (!scope || !scope.trace || scope.trace !== traceId() || options.headers?.Authorization !== 'Bearer ' + scope.nonce ||
      sites[1]?.scriptName !== dispatchFile || sites[2]?.scriptName !== traceFile) stop(ctx.row, 'provenance');
  const request = scope.request;
  scope.request = null;
  if (!request || request.attempt !== ctx.row.calls.length + 1 || request.path !== path ||
      request.digest !== hash('sha256', options.body)) stop(ctx.row, 'provenance');
}

export function hasCredential(text, config) {
  return [adminLogin.password, httpToken, modelKey, config.apiKey, ...(config.secrets ?? [])]
    .some(key => key && (text.includes(key) || text.includes(JSON.stringify(key).slice(1, -1))));
}

const allowed = new Set([timeToolName, knowledgeToolName, taskPlanName, taskContinuationName,
  ...calculatorTools.map(tool => tool.name), ...reminderTools.map(tool => tool.name)]);
const loopback = /^http:\/\/127\.0\.0\.1:\d{1,5}\/api\/login$/u;
const citation = /^\/api\/chat\?citation=[a-f0-9]{32}:\d+&start=\d+&end=\d+$/u;

export function chatBody({ item, requestId }) {
  const body = { lifecycle: 'durable', requestId, question: item.question };
  if (item.fault) body.mode = 'knowledge';
  return body;
}

function localPath(ctx, path, options) {
  const headers = new Headers(options.headers);
  if (!headers.has('cookie')) return false;
  if (options.method === 'POST') return path === '/api/chat' && options.body === JSON.stringify(chatBody(ctx));
  return options.method === 'GET' && !options.body &&
    (citation.test(path) || path === '/api/chat/history?lifecycle=durable&threadId=' + ctx.thread);
}

function inspect(ctx, config, url, options) {
  const { candidate } = config;
  const { row, item } = ctx;
  const chat = candidate.protocol === 'chat';
  const endpoint = candidate.base + (chat ? '/chat/completions' : '/responses');
  if (url !== endpoint || options.method !== 'POST' || options.redirect !== 'error') stop(row, 'wire');
  const body = JSON.parse(options.body);
  const messages = chat ? body.messages : body.input;
  const tools = body.tools ?? [];
  if (body.model !== candidate.model || !messages?.length || !Array.isArray(messages) ||
      (!chat && body.store !== false) || !functionToolsOnly(body) ||
      tools.some(t => !allowed.has(chat ? t.function?.name : t.name)) ||
      ![undefined, 'auto', 'none'].includes(body.tool_choice)) stop(row, 'wire');
  if (hasCredential(options.body, config)) stop(row, 'secret');
  if (item.passages.some(part => item.forbidden.includes(part.key) && options.body.includes(part.body))) stop(row, 'acl');
  const purpose = row.events.findLast(event => event.stage === 'model.request')?.purpose;
  if (!purpose || row.events.filter(e => e.stage === 'model.request').length !== row.calls.length + 1) stop(row, 'trace');
  const { material, visible } = inspectMaterial(row, messages);
  const call = { purpose, visible, offers: tools.map(t => (t.function ?? t).name), stream: Boolean(body.stream) };
  if (!item.fault && !row.calls.some(c => c.purpose === 'answer')) {
    const users = messages.filter(m => m.role === 'user');
    const question = purpose === 'preference' ? material?.当前原话 : users[0]?.content;
    if (['answer', 'preference'].includes(purpose) && (users.length !== 1 || question !== item.question)) stop(row, 'question');
  }
  consumeValidation(row, visible);
  config.observeAudit?.(ctx, call, material, traceId());
  return { body, material, call };
}

async function dispatch(ctx, config, url, options) {
  const { row, item } = ctx;
  if (row.block) stop(row, row.block);
  let checked;
  try { checked = inspect(ctx, config, url, options); }
  catch { stop(row, 'wire'); }
  const { body, material, call } = checked;
  row.calls.push(call);
  const { candidate, apiKey, simulate, campaign } = config;
  if (options.signal.aborted) {
    call.cancelled = true;
    options.signal.throwIfAborted();
  }
  if (item.fault && !row.seed) {
    if (call.purpose !== 'knowledge_answer' || material?.question !== item.question ||
        call.visible.length !== sourceList(row).length) stop(row, 'control');
    try { row.seed = seed(item, sourceList(row)); }
    catch { stop(row, 'control'); }
    call.seeded = true;
    return packet(candidate.protocol, row.seed, [], { stream: call.stream });
  }
  if (simulate) return simulate(ctx, body, material, call);
  if (!apiKey || !campaign || !candidate.base.startsWith('https://')) stop(row, 'wire');
  try { call.number = campaign.reserve(row.id); }
  catch { stop(row, 'budget'); }
  try {
    const response = await directPost(url, options, apiKey);
    call.http = response.status;
    return response;
  } catch {
    call.transport = options.signal.aborted ? 'timeout' : 'network';
    throw Error('上游请求失败');
  }
}

export function guarded(config, current, local = globalThis.fetch) {
  let origin;
  const transport = async (url, options = {}) => {
    const ctx = current();
    const headers = new Headers(options.headers);
    const send = () => {
      const values = [url, ...headers.values(), options.body];
      if (config.apiKey && values.some(v => v?.includes(config.apiKey))) throw Error('凭据隔离');
      return local(url, { ...options, redirect: 'error' });
    };
    if (!origin && !ctx && loopback.test(url) && options.method === 'POST' && headers.get('origin') === new URL(url).origin &&
        isDeepStrictEqual(JSON.parse(options.body), adminLogin)) {
      const sites = getCallSites(3);
      if (sites[1]?.scriptName !== loginFile || sites[2]?.scriptName !== fixtureFile) throw Error('登录来源异常');
      origin = new URL(url).origin;
      return send();
    }
    if (!ctx) throw Error('非评测请求');
    if (origin && typeof url === 'string' && url.startsWith(origin + '/') && headers.get('origin') === origin &&
        getCallSites(2)[1]?.scriptName === fixtureFile &&
        localPath(ctx, url.slice(origin.length), options)) return send();
    const path = config.candidate.protocol === 'chat' ? '/chat/completions' : '/responses';
    claim(ctx, getCallSites(4), options, path);
    return dispatch(ctx, config, url, options);
  };
  return transport;
}

// Recovery may invoke the original responder's callback after a separate reviewer has returned.
export function fixtureAnswer(config, row, knowledge, reply, ...args) {
  if (reply.systemPrompt) stop(row, 'prompt');
  const scope = active.get(row) ?? { trace: traceId(), nonce: randomUUID() };
  if (!scope.trace || scope.trace !== traceId()) stop(row, 'provenance');
  active.set(row, scope);
  (config.secrets ??= new Set()).add(scope.nonce);
  const candidate = { ...config.candidate, apiKey: scope.nonce };
  const onModelRequestDigest = (path, purpose, digest) => {
    const request = scope.request;
    if (!request || request.path !== path || request.purpose !== purpose || scope.trace !== traceId() ||
        request.digest !== undefined && request.digest !== digest) stop(row, 'provenance');
    request.digest = digest;
  };
  args[3] = { ...args[3], onModelRequestDigest };
  return responder({ reply }, { pool: [candidate], knowledge })(...args);
}

// One non-redirecting request per durable reservation. Never pass the live credential to the fixture.
function directPost(url, { body, signal }, apiKey) {
  return new Promise((resolve, reject) => {
    const req = request(url, {
      agent: new Agent({ keepAlive: false }), method: 'POST', signal, rejectUnauthorized: true,
      headers: { authorization: 'Bearer ' + apiKey, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    }, response => {
      const status = response.statusCode;
      const empty = [204, 205].includes(status) || status >= 300 && status < 400;
      if (empty) response.destroy();
      const headers = { 'content-type': response.headers['content-type'] ?? '', 'retry-after': response.headers['retry-after'] ?? '' };
      resolve(new Response(empty ? null : Readable.toWeb(response), { status, headers }));
    });
    req.once('error', () => reject(Error('上游传输失败')));
    req.end(body);
  });
}
