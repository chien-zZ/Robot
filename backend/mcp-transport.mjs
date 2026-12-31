import https from 'node:https';
import http from 'node:http';
import { mcpAddresses, validEndpoint } from './mcp-endpoint.mjs';
import { McpError, requestMcp, timed } from './mcp-http.mjs';

export { McpError } from './mcp-http.mjs';

const protocol = '2025-06-18';
const stateless = '2026-07-28';
const supported = new Set(['2025-11-25', protocol, '2025-03-26']);
const catalogBytes = 256 * 1024;
const maxPages = 16;
const tailMs = 25;

function retryAfter(value) {
  if (typeof value !== 'string') return null;
  const now = Date.now();
  const at = /^\d+$/u.test(value) ? now + Number(value) * 1000 : Date.parse(value);
  return at > now ? new Date(Math.min(at, now + 86400000)) : null;
}

function checkResponse(response, sessionId) {
  const { statusCode: status, headers } = response;
  if (status === 401 || status === 403) throw Object.assign(new McpError('auth'), { httpStatus: status });
  if (status === 404 && sessionId) throw new McpError('session_expired');
  if (status === 429) throw new McpError('rate_limited', { transient: true, retryAt: retryAfter(headers['retry-after']) });
  if (status === 408 || status >= 500) throw new McpError('upstream', { transient: true });
  if (status >= 300 || status < 200) throw new McpError('http');
  if (headers['content-encoding'] && headers['content-encoding'] !== 'identity') throw new McpError('malformed');
}

function parseJson(value) {
  try {
    return JSON.parse(value);
  } catch {
    throw new McpError('malformed');
  }
}

function declaredLength(response, limit) {
  const value = response.headers['content-length'];
  if (typeof value !== 'string' || !/^\d+$/u.test(value)) return null;
  const length = Number(value);
  if (length > limit) throw new McpError('oversized');
  return length;
}

async function drainTail(response, chunks, remaining, signal, { finite, grace }) {
  if (!response.complete && !finite && !grace) return;
  const expired = new Error('mcp_tail_expired');
  const timer = !response.complete && !finite && setTimeout(() => {
    // The parser may already have received the final chunk while the stream drains.
    if (!response.complete) response.destroy(expired);
  }, tailMs).unref();
  try {
    for await (const chunk of chunks) {
      remaining -= chunk.length;
      if (remaining < 0) throw new McpError('oversized');
    }
  } catch (error) {
    if (error !== expired) throw error;
  } finally {
    clearTimeout(timer);
  }
  signal.throwIfAborted();
}

async function readReply(response, id, limit, { signal, pooled, finite }) {
  const type = response.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
  if (type !== 'text/event-stream' && type !== 'application/json') throw new McpError('malformed');
  const grace = pooled && /(?:^|,)\s*chunked\s*$/iu.test(response.headers['transfer-encoding'] ?? '');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const chunks = response[Symbol.asyncIterator]();
  let buffer = '', bytes = 0;
  for await (const chunk of chunks) {
    bytes += chunk.length;
    if (bytes > limit) throw new McpError('oversized');
    buffer += decoder.decode(chunk, { stream: true });
    if (type === 'application/json') continue;
    let boundary;
    while ((boundary = /\r\n\r\n|\n\n|\r\r|\r\n\n|\n\r\n/u.exec(buffer))) {
      const lines = buffer.slice(0, boundary.index).split(/\r\n|\r|\n/u);
      buffer = buffer.slice(boundary.index + boundary[0].length);
      const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /u, '')).join('\n');
      if (!data) continue;
      const packet = parseJson(data);
      if (packet?.id !== id) continue;
      await drainTail(response, chunks, limit - bytes, signal, { finite, grace });
      return packet;
    }
  }
  if (type === 'application/json') return parseJson(buffer + decoder.decode());
  throw new McpError('malformed');
}

function target(settings) {
  const url = new URL(settings.endpoint);
  if (!validEndpoint(settings.endpoint)) throw new McpError('endpoint');
  for (const [key, value] of Object.entries(settings.query_params ?? {})) url.searchParams.set(key, value);
  const headers = { ...settings.extra_headers, accept: 'application/json, text/event-stream', 'content-type': 'application/json' };
  const secret = settings.credential;
  if (settings.auth_mode === 'bearer') headers.authorization = 'Bearer ' + secret;
  if (settings.auth_mode === 'header') headers[settings.auth_name] = secret;
  if (settings.auth_mode === 'query') url.searchParams.set(settings.auth_name, secret);
  return { url, headers };
}

const sendImmediately = async (_method, send) => send();

function rpcFor(settings, session, addresses, options) {
  const { signal, send = requestMcp, beforeSend = sendImmediately, metrics, reused, protectTrace, protectSession, onBusinessSend } = options;
  return async (method, params, limit = catalogBytes, notification = false) => {
    const id = notification ? undefined : ++session.serial;
    const modern = method === 'server/discover' || session.headers['mcp-protocol-version'] === stateless;
    if (modern) {
      session.headers['mcp-protocol-version'] = stateless;
      params = { ...params, _meta: { ...params?._meta,
        'io.modelcontextprotocol/protocolVersion': stateless,
        'io.modelcontextprotocol/clientCapabilities': {},
        'io.modelcontextprotocol/clientInfo': { name: 'Echo', version: '1' },
      } };
    }
    const data = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    signal.throwIfAborted();
    const { url, headers } = session;
    const options = { addresses, signal, headers: { ...headers, 'content-length': Buffer.byteLength(data),
      ...(modern && { 'mcp-method': method }), ...(modern && params.name && { 'mcp-name': params.name }) },
      data, connectMs: settings.connect_ms, connection: session.connection, metrics, method,
      beforeSend: (method, submit, assertReady) => beforeSend(method, () => {
        submit();
        if (method === 'tools/call') onBusinessSend?.();
        if (!metrics) return;
        metrics.requests++;
        if (method === 'initialize') metrics.initializations++;
        if (method === 'tools/call') {
          metrics.businessRequests = 1;
          metrics.sessionReused = reused;
          metrics.stateful = Boolean(headers['mcp-session-id']);
        }
      }, assertReady),
    };
    const response = await send(url, options);
    const read = () => consume(response, headers, id, limit, { method, notification, protectTrace, protectSession, signal, pooled: !!session.connection });
    return method === 'tools/call' ? timed(metrics, 'bodyMs', read) : read();
  };
}

async function abortable(promise, signal, failure) {
  let abort;
  const stopped = new Promise((_, reject) => {
    abort = () => reject(new McpError(signal.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled', { transient: true }));
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
  try {
    return await Promise.race([promise, stopped]);
  } catch (error) {
    throw error instanceof McpError ? error : new McpError(failure);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

async function consume(response, headers, id, limit, { method, notification, protectTrace, protectSession, signal, pooled }) {
  try {
    if (method === 'initialize' && [400, 404, 405].includes(response.statusCode)) throw new McpError('probe');
    checkResponse(response, headers['mcp-session-id']);
    const length = declaredLength(response, limit);
    if (notification) {
      if (response.statusCode !== 202 && response.statusCode !== 204) throw new McpError('malformed');
      const finite = response.statusCode === 204 || length === 0;
      await drainTail(response, response[Symbol.asyncIterator](), limit, signal, { finite, grace: pooled });
      return;
    }
    const packet = await readReply(response, id, limit, { signal, pooled, finite: length !== null });
    if (packet?.jsonrpc !== '2.0' || packet.id !== id) throw new McpError('malformed');
    if (packet.error) {
      if (method === 'initialize' && [-32601, -32602, -32600, -32022, -32020].includes(packet.error.code)) throw new McpError('probe');
      throw new McpError('rpc_error');
    }
    if (!packet.result || typeof packet.result !== 'object' || Array.isArray(packet.result)) throw new McpError('malformed');
    if (method === 'initialize') {
      if (packet.result.protocolVersion === stateless) throw new McpError('probe');
      if (!supported.has(packet.result.protocolVersion)) throw new McpError('protocol');
      headers['mcp-protocol-version'] = packet.result.protocolVersion;
      const session = response.headers['mcp-session-id'];
      if (session !== undefined) {
        if (typeof session !== 'string' || !/^[\x21-\x7E]{1,256}$/u.test(session)) throw new McpError('malformed');
        headers['mcp-session-id'] = session;
        protectTrace?.([session, encodeURIComponent(session)]);
        protectSession?.(session);
      }
    }
    return packet.result;
  } finally {
    if (!response.readableEnded) response.destroy();
  }
}

async function initialize(rpc, metrics) {
  try {
    await timed(metrics, 'initializeMs', () => rpc('initialize', {
      protocolVersion: protocol, capabilities: {}, clientInfo: { name: 'Echo', version: '1' },
    }));
  } catch (error) {
    if (error.code !== 'probe') throw error;
    const discovered = await rpc('server/discover', {});
    if (!Array.isArray(discovered.supportedVersions) || !discovered.supportedVersions.includes(stateless)) throw new McpError('protocol');
    return;
  }
  await timed(metrics, 'initializedMs', () => rpc('notifications/initialized', undefined, undefined, true));
}

function transportError(error, signal, parent) {
  if (signal.aborted) return new McpError(parent?.aborted ? 'cancelled' : 'timeout', { transient: !parent?.aborted });
  if (error instanceof McpError || error?.status) return error;
  if (error?.code === 'ERR_ENCODING_INVALID_ENCODED_DATA') return new McpError('malformed');
  if (error?.code?.startsWith('ERR_TLS') || /CERT|SELF_SIGNED/u.test(error?.code ?? '')) return new McpError('endpoint');
  return new McpError('network', { transient: true });
}

function resolveTarget(settings, { signal, resolve, publicResolve, metrics }) {
  const lookupSignal = AbortSignal.any([signal, AbortSignal.timeout(settings.connect_ms)]);
  return timed(metrics, 'dnsMs', () => {
    lookupSignal.throwIfAborted();
    return abortable(mcpAddresses(settings.endpoint, { resolve, publicResolve, signal: lookupSignal }), lookupSignal, 'endpoint');
  });
}

async function withSession(settings, options, work) {
  const parent = options?.signal;
  const deadline = AbortSignal.timeout(settings.execution_ms);
  const signal = parent ? AbortSignal.any([deadline, parent]) : deadline;
  try {
    const session = { ...target(settings), serial: 0 };
    const context = { ...options, signal };
    const addresses = await resolveTarget(settings, context);
    const rpc = rpcFor(settings, session, addresses, context);
    await initialize(rpc);
    return await work(rpc);
  } catch (error) {
    throw transportError(error, signal, parent);
  }
}

async function listTools(rpc) {
  const tools = [], seen = new Set();
  let cursor;
  for (let page = 0; page < maxPages; page++) {
    const result = await rpc('tools/list', cursor ? { cursor } : {});
    if (!Array.isArray(result.tools)) throw new McpError('malformed');
    tools.push(...result.tools);
    if (tools.length > 256) throw new McpError('oversized');
    cursor = result.nextCursor;
    if (cursor === undefined) return tools;
    if (typeof cursor !== 'string' || !cursor || cursor.length > 2048 || seen.has(cursor)) throw new McpError('malformed');
    seen.add(cursor);
  }
  throw new McpError('oversized');
}

export function discoverMcp(settings, options) {
  return withSession(settings, options, listTools);
}

export async function checkMcp(settings, options) {
  await withSession(settings, options, () => {});
}

function toolCall(rpc, settings, name, args, operationId) {
  const meta = operationId ? { _meta: { 'lab.example/operationId': operationId } } : {};
  return rpc('tools/call', { name, arguments: args, ...meta }, settings.result_bytes + 256);
}

export function callMcp(settings, name, args, options) {
  return withSession(settings, options, rpc => toolCall(rpc, settings, name, args));
}

function closeSession(lane) {
  lane.session?.connection.agent.destroy();
  lane.session = undefined;
}

function preferAlternate(addresses, pin) {
  if (!pin) return addresses;
  const index = addresses.findIndex(({ address, family }) => address === pin.address && family === pin.family);
  if (index < 0) return addresses;
  return [...addresses.slice(0, index), ...addresses.slice(index + 1), addresses[index]];
}

async function callInLane(lane, settings, name, args, options) {
  const { signal, parent, metrics } = options;
  const next = target(settings);
  let businessSent = false;
  try {
    if (options.beforeConnect) await options.beforeConnect(signal);
    const addresses = await resolveTarget(settings, options);
    signal.throwIfAborted();
    options.protectTrace?.([next.url.href, ...addresses.map(({ address }) => address)]);
    const signature = JSON.stringify([settings.revision, settings.execution_revision, next.url.href,
      Object.entries(next.headers).sort(), addresses.map(({ address, family }) => `${family}:${address}`).sort()]);
    if (lane.session?.signature !== signature) {
      closeSession(lane);
      lane.session = { ...next, signature, serial: 0, ready: false, connection: {
        agent: new (next.url.protocol === 'http:' ? http : https).Agent({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1, maxCachedSessions: 0 }),
      } };
    }
    const session = lane.session;
    const candidates = lane.failedPin?.signature === signature ? preferAlternate(addresses, lane.failedPin.pin) : addresses;
    const rpc = rpcFor(settings, session, candidates, {
      ...options, reused: session.ready, onBusinessSend: () => { businessSent = true; },
    });
    if (!session.ready) {
      await initialize(rpc, metrics);
      signal.throwIfAborted();
      session.ready = true;
    } else options.protectSession?.(session.headers['mcp-session-id']);
    const operationId = options.checkCatalog && await options.checkCatalog(await listTools(rpc), signal);
    return await toolCall(rpc, settings, name, args, operationId);
  } catch (error) {
    const failure = transportError(error, signal, parent);
    if (!businessSent && options.renewAccess && (failure.renewAccess || failure.httpStatus === 401)) {
      closeSession(lane);
      const renewed = await options.renewAccess(signal, failure);
      signal.throwIfAborted();
      // Stay in this lane with the original deadline and repeat the entire preflight at most once.
      return callInLane(lane, renewed, name, args, { ...options, renewAccess: undefined });
    }
    const broken = !businessSent && ['network', 'timeout'].includes(failure.code);
    const session = lane.session;
    if (broken && session?.connection.pin) lane.failedPin = { signature: session.signature, pin: session.connection.pin[0] };
    if (broken || !session?.ready || ['session_expired', 'auth', 'endpoint'].includes(failure.code)) closeSession(lane);
    throw failure;
  }
}

export function createMcpTurn(turnSignal) {
  const lanes = new Map();
  const closed = new AbortController();
  function close() {
    turnSignal?.removeEventListener('abort', close);
    closed.abort();
    for (const lane of lanes.values()) closeSession(lane);
    lanes.clear();
  }
  if (turnSignal?.aborted) close();
  else turnSignal?.addEventListener('abort', close, { once: true });
  return {
    close,
    async call(settings, name, args, options) {
      const parent = options.signal ? AbortSignal.any([closed.signal, options.signal]) : closed.signal;
      const signal = AbortSignal.any([parent, AbortSignal.timeout(settings.execution_ms)]);
      const { awaitPrevious, metrics } = options;
      let waiting = true, release;
      try {
        const lane = await timed(metrics, 'queueMs', async () => {
          signal.throwIfAborted();
          // Wait for committed settlements before taking a lane. Reservation order can differ from promise order.
          if (awaitPrevious) await abortable(awaitPrevious(signal), signal, 'unavailable');
          signal.throwIfAborted();
          let lane = lanes.get(settings.id);
          if (!lane) {
            lane = { tail: Promise.resolve() };
            lanes.set(settings.id, lane);
          }
          const previous = lane.tail;
          const { promise, resolve } = Promise.withResolvers();
          release = resolve;
          lane.tail = previous.then(() => promise);
          await abortable(previous, signal, 'unavailable');
          signal.throwIfAborted();
          return lane;
        });
        waiting = false;
        if (metrics) metrics.queueStatus = 'acquired';
        return await callInLane(lane, settings, name, args, { ...options, signal, parent });
      } catch (error) {
        if (waiting && metrics) metrics.queueStatus = signal.aborted ? (parent.aborted ? 'cancelled' : 'timeout') : 'failed';
        if (waiting && signal.aborted && !parent.aborted) {
          if (metrics) metrics.queueTimeout = true;
          throw new McpError('timeout', { localQueue: true });
        }
        throw transportError(error, signal, parent);
      } finally {
        release?.();
      }
    },
  };
}
