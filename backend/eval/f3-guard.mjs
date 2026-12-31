import { closeSync, constants, fsyncSync, mkdirSync, openSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs';
import { Agent, request } from 'node:https';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { isDeepStrictEqual, parseEnv } from 'node:util';
import { functionToolsOnly } from '../model-adapter.mjs';
import { timeToolName } from '../assistant-tools.mjs';
import { calculationOperands, calculateToolName, calculatorTools, normalizeNumericText } from '../calculator.mjs';
import { taskContinuationName, taskPlanName } from '../task-plan.mjs';
import { chatRejection, chatRequestFields, startRecoveryPost } from './f3-diagnostics.mjs';

const base = 'https://api.nbility.ai/v1';
const model = 'gpt-6.1-sol';
const pilotCap = 4;
const expandedCap = 48;
const round3eCap = 96;
const pilotHeader = `00F-3 pilot cap=${pilotCap}`;
const round3eHeader = `00F-3E retest cap=${round3eCap}`;
const localTools = new Set([timeToolName, ...calculatorTools.map(tool => tool.name)]);
const artifactIdPattern = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/u;
export const isPilotLocalTool = name => localTools.has(name);

export function providerConfig(source, protocol) {
  const selected = source.split(/\r?\n/u).filter(line => /^\s*(?:export\s+)?LLM_(?:BASE_URL|MODEL|API_KEY)\s*=/u.test(line));
  const { LLM_BASE_URL, LLM_MODEL, LLM_API_KEY } = parseEnv(selected.join('\n'));
  if (selected.length !== 3 || LLM_BASE_URL !== base || LLM_MODEL !== model || !/^[\w.~+/=-]+$/u.test(LLM_API_KEY ?? '') ||
      !['chat', 'responses'].includes(protocol)) throw Error('Invalid pilot provider configuration');
  return { base, model, apiKey: LLM_API_KEY, protocol };
}

export function parseCampaignLedger(text) {
  const [header, ...rows] = text.split('\n');
  const round3e = header === round3eHeader;
  let ceiling = round3e ? round3eCap : pilotCap;
  let consumed = 0, welcomed = false;
  const posts = new Map();
  const reservations = [];
  let welcomeArtifactId = null;
  const invalid = () => { throw Error('Pilot ledger invalid'); };
  if ((!round3e && header !== pilotHeader) || rows.pop() !== '') invalid();
  for (const row of rows) {
    const [tag, id, extra] = row.split(' ');
    if (extra !== undefined || !artifactIdPattern.test(id ?? '')) invalid();
    if (tag === 'welcome-v1') {
      if (round3e || welcomed || (posts.get(id) ?? 0) < 2) invalid();
      welcomed = true;
      welcomeArtifactId = id;
      ceiling = expandedCap;
    } else {
      if (tag !== String(++consumed) || consumed > ceiling) invalid();
      reservations.push({ number: consumed, artifactId: id });
      posts.set(id, (posts.get(id) ?? 0) + 1);
    }
  }
  return { consumed, welcomed, posts, reservations, welcomeArtifactId, ceiling };
}

export function openCampaign(directory, expanded = false, round3e = false) {
  const ledger = join(directory, 'posts.log');
  const owner = join(directory, 'owner');
  const header = `${round3e ? round3eHeader : pilotHeader}\n`;
  mkdirSync(dirname(directory), { recursive: true });
  let fresh = false;
  try {
    mkdirSync(directory, { mode: 0o700 });
    fresh = true;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  mkdirSync(owner);
  try {
    if (fresh) writeFileSync(ledger, header, { flag: 'wx', mode: 0o600, flush: true });
    const contents = readFileSync(ledger, 'utf8');
    if (!contents.startsWith(header)) throw Error('Pilot ledger invalid');
    let { consumed, welcomed, posts } = parseCampaignLedger(contents);
    if (!round3e && expanded && !welcomed) throw Error('A successful pilot welcome receipt is required');
    const cap = round3e ? round3eCap : expanded ? expandedCap : pilotCap;
    let closed = false, failed = false;
    const append = line => {
      try {
        const file = openSync(ledger, constants.O_WRONLY | constants.O_APPEND);
        try { writeFileSync(file, line + '\n'); fsyncSync(file); }
        finally { closeSync(file); }
      } catch (error) { failed = true; throw error; }
    };
    return {
      remaining: () => closed || failed ? 0 : Math.max(0, cap - consumed),
      reserve(id) {
        if (closed || failed || consumed >= cap || !artifactIdPattern.test(id)) throw Error('Pilot budget unavailable');
        append(`${++consumed} ${id}`);
        posts.set(id, (posts.get(id) ?? 0) + 1);
        return consumed;
      },
      acceptWelcome({ artifactId, case: id, outcome, checks }) {
        if (round3e || closed || failed || expanded || id !== 'welcome' || outcome !== 'goal_met' ||
            !checks?.approvedAndSaved || !checks.expectedAnswer || !checks.expectedTools || (posts.get(artifactId) ?? 0) < 2) {
          throw Error('Invalid pilot welcome receipt');
        }
        if (!welcomed) append(`welcome-v1 ${artifactId}`);
        welcomed = true;
      },
      close() { closed = true; rmdirSync(owner); },
    };
  } catch (error) {
    rmdirSync(owner);
    throw error;
  }
}

// An explicit HTTPS agent bypasses ambient proxy settings. One invocation makes one POST.
function directPost(url, { body, signal }, apiKey) {
  return new Promise((resolve, reject) => {
    const agent = new Agent({ keepAlive: false });
    const failure = () => reject(Error('Provider transport failed'));
    const req = request(url, { agent, method: 'POST', signal, rejectUnauthorized: true, headers: {
      authorization: `Bearer ${apiKey}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body),
    } }, res => {
      const status = res.statusCode;
      const headers = { 'content-type': res.headers['content-type'] ?? '', 'retry-after': res.headers['retry-after'] ?? '' };
      const empty = status === 204 || status === 205 || (status >= 300 && status < 400);
      if (empty) res.destroy();
      resolve(new Response(empty ? null : Readable.toWeb(res), { status, headers }));
    });
    req.once('error', failure);
    req.end(body);
  });
}

function json(value) {
  try { return JSON.parse(value); } catch { return null; }
}

export function multiplicationOperands(expression) {
  if (typeof expression !== 'string' || expression.length > 40) return [];
  const normalized = normalizeNumericText(expression).replaceAll('×', '*');
  if (!/^[\d()\s]+\*[\d()\s]+$/u.test(normalized)) return [];
  const operands = calculationOperands(normalized);
  return operands.length === 2 && operands.every(value => /^\d{1,6}$/u.test(value)) ? operands.map(Number) : [];
}

function captureCalculation(row, payload, protocol) {
  const chat = protocol === 'chat';
  const input = chat ? payload.messages : payload.input;
  for (const item of Array.isArray(input) ? input : []) {
    if (chat ? item?.role !== 'tool' : item?.type !== 'function_call_output') continue;
    const result = json(chat ? item.content : item.output);
    const data = result?.data;
    if (result?.tool !== calculateToolName || result.ok !== true || typeof data?.expression !== 'string') continue;
    const operands = multiplicationOperands(data.expression);
    // Valid but out-of-contract arithmetic is observed. Keep only canonical integers or a mismatch marker.
    if (!operands.length && !calculationOperands(data.expression).length) continue;
    const value = data.result;
    const integer = ['number', 'string'].includes(typeof value) && /^-?\d{1,16}$/u.test(String(value)) && Number.isSafeInteger(Number(value));
    const receipt = operands.length && integer
      ? { expression: operands.join('*'), result: Number(value) } : { expression: null, result: null };
    if (!row.calculationFeedback.some(item => isDeepStrictEqual(item, receipt))) row.calculationFeedback.push(receipt);
  }
}

async function submitProvider({ config, campaign, row, endpoint, options, payload, offers, recoveryTurn, post }) {
  let number;
  try { number = campaign.reserve(row.artifactId); }
  catch { row.ledgerFailure = true; throw Error('Pilot ledger write failed'); }
  const attempt = { number, offers, tokens: null, costUsd: null };
  if (config.protocol === 'chat') attempt.chatFields = chatRequestFields(payload);
  if (recoveryTurn) startRecoveryPost(attempt, recoveryTurn(row), options.signal);
  row.posts.push(attempt);
  row.activePost = attempt;
  if (row.documentId && Array.isArray(row.calculationFeedback)) captureCalculation(row, payload, config.protocol);
  try {
    const response = await post(endpoint, options, config.apiKey);
    attempt.http = response.status;
    if (config.protocol === 'chat' && [400, 422].includes(response.status)) {
      const read = response.json.bind(response);
      response.json = async () => {
        const envelope = await read();
        attempt.chatRejection = chatRejection(envelope?.error);
        return envelope;
      };
    }
    return response;
  } catch (error) {
    attempt.transportFailure = true;
    throw error;
  }
}

export function guardedFetch({ config, current, campaign, localFetch, currentUpload, beforeAudit, recoveryTurn, post = directPost }) {
  let origin;
  const endpoint = config && base + (config.protocol === 'chat' ? '/chat/completions' : '/responses');
  const loopback = /^http:\/\/127\.0\.0\.1:\d{1,5}\/api\/login$/u;
  return async (url, options = {}) => {
    const row = current();
    const rejectWire = () => {
      if (row) row.wireBlocks.push(url === endpoint ? 'invalid-provider-request' : 'unapproved-endpoint');
      throw Error('Pilot blocked outbound request');
    };
    const local = headers => {
      if (config && [...headers.values(), options.body].some(value => value?.includes(config.apiKey))) return rejectWire();
      return localFetch(url, { ...options, redirect: 'error' });
    };
    const upload = currentUpload?.();
    if (upload) {
      const headers = new Headers(options.headers);
      const login = url === upload.origin + '/api/login' && headers.get('content-type') === 'application/json';
      const filename = /^\/api\/knowledge\/documents\?filename=f3-([\da-f-]+)\.md&visibility=workspace$/u.exec(upload.path)?.[1];
      const document = artifactIdPattern.test(filename ?? '') && url === upload.origin + upload.path &&
        options.body === upload.body && headers.has('cookie') &&
        headers.get('content-type') === 'application/octet-stream';
      if (!row || row.posts.length || !loopback.test(upload.origin + '/api/login') || options.method !== 'POST' ||
          headers.get('origin') !== upload.origin || !(login || document)) return rejectWire();
      return local(headers);
    }
    if (typeof url === 'string' && !origin && loopback.test(url) && options.method === 'POST' && !row) {
      origin = new URL(url).origin;
    }
    const cite = row?.documentId && /^[\da-f]{32}$/u.test(row.documentId) && `${origin}/api/chat?citation=${row.documentId}:1&start=`;
    if (origin && cite && options.method === 'GET' && typeof url === 'string' && url.startsWith(cite) &&
        /^\d{1,6}&end=\d{1,6}$/u.test(url.slice(cite.length))) return local(new Headers(options.headers));
    if (origin && row?.consent && artifactIdPattern.test(row.requestId) && url === `${origin}/api/chat/requests/${row.requestId}/action`) {
      const headers = new Headers(options.headers);
      const input = json(options.body);
      if (options.method === 'GET' || options.method === 'POST' && input?.decision === 'decline' &&
          headers.get('origin') === origin && headers.has('cookie') && isDeepStrictEqual(input, row.decline)) return local(headers);
      return rejectWire();
    }
    if (origin && typeof url === 'string' && url.startsWith(origin + '/api/chat/requests/') && options.method === 'GET' &&
        !artifactIdPattern.test(url.slice((origin + '/api/chat/requests/').length))) return rejectWire();
    if (origin && typeof url === 'string' && (url === origin + '/api/login' && options.method === 'POST' ||
      [origin + '/api/chat', origin + '/api/chat/threads'].includes(url) && options.method === 'POST' ||
      url.startsWith(origin + '/api/chat/requests/') && options.method === 'GET' ||
      options.method === 'GET' && (url === origin + '/api/chat/history?lifecycle=durable' ||
        url.startsWith(origin + '/api/chat/history?lifecycle=durable&threadId=') && artifactIdPattern.test(url.split('=').at(-1))))) {
      return local(new Headers(options.headers));
    }
    if (!row || !config || url !== endpoint || options.method !== 'POST' || options.redirect !== 'error') return rejectWire();
    const payload = json(options.body);
    if (!payload || options.body.includes(config.apiKey)) return rejectWire();
    const tools = payload.tools ?? [];
    const name = tool => config.protocol === 'chat' ? tool.function?.name : tool.name;
    const allowed = tool => isPilotLocalTool(tool) || row.toolNames?.includes(tool) || row.planning && tool === taskPlanName ||
      row.boundary?.ready === true && tool === taskContinuationName;
    if (payload.model !== model || !functionToolsOnly(payload) || tools.some(tool => !allowed(name(tool))) ||
      (payload.tool_choice !== undefined && !['auto', 'none'].includes(payload.tool_choice))) return rejectWire();
    if (row.reminderWrite && !tools.length && typeof json(payload.input?.at(-1)?.content)?.draft === 'string') await beforeAudit?.(row);
    options.signal?.throwIfAborted();
    if (!campaign.remaining() || row.posts.length >= (row.casePostLimit ?? Infinity)) {
      row.budgetBlocked = true;
      throw Error('Pilot budget unavailable');
    }
    return submitProvider({ config, campaign, row, endpoint, options, payload, offers: tools.map(name), recoveryTurn, post });
  };
}
