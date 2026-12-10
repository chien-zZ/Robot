import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { problem } from './http-errors.mjs';
import { accountSession } from './console-auth.mjs';
import { webChat } from './web-chat.mjs';
import { isUuid } from './web-threads.mjs';
import { accountAvatar, accountProfile } from './account-profile.mjs';
import { host } from './console-listener.mjs';
import { withAccessLog } from './http-access-log.mjs';
import { traceDetail, traceEventBody, traceList } from './trace-query.mjs';

async function input(req, maxBytes = 16000) {
  if (!/^application\/json\b/.test(req.headers['content-type'] || '')) throw problem(415, '需要 JSON 请求');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw problem(413, '提交内容过长');
    chunks.push(chunk);
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString());
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error();
    return data;
  } catch { throw problem(400, '无效的 JSON 请求'); }
}

function instanceRoutes(fleet, store, provision) {
  const changing = new Set();
  const reads = new Map([
    ['qr', slot => fleet.qr(slot)],
    ['directory', (slot, query) => fleet.directoryList(slot, query.get('account'), query.get('kind'))],
    ['history', (slot, query) => fleet.transcript(slot, query.get('account'), query.get('kind'), query.get('target'))],
  ]);
  const writes = new Map([
    ['login', async slot => {
      const wechat = fleet.wechat;
      if (slot !== wechat?.slot) throw problem(404, '未找到操作');
      await wechat.login();
    }],
    ['delete', (slot, data) => {
      if (!provision) throw problem(404, '未找到操作');
      return provision.remove(slot, data);
    }],
    ['pause', async (slot, data) => { await store.pause(slot, fleet.accountKey(slot, data.account)); }],
    ['authorize', async (slot, data) => {
      if (!data.account || (await fleet.current(slot)).account !== data.account) throw problem(409, '登录账号已改变，请刷新');
      await store.authorize(slot, fleet.accountKey(slot, data.account));
    }],
    ['toggle', async (slot, data) => {
      if (typeof data.enabled !== 'boolean') throw problem(422, '请选择开启或关闭');
      await fleet.requireTarget(slot, data.account, data.kind, data.target);
      await store.toggle(fleet.accountKey(slot, data.account), data.kind, data.target, data.enabled);
    }],
    ['clear-memory', async (slot, data) => {
      if (data.confirmed !== true) throw problem(422, '请确认清理记忆');
      await fleet.clearMemory(slot, data.account, data.kind, data.target);
    }],
  ]);
  return async ({ req, params: [slot, action], data, query }) => {
    if (!fleet.ids.includes(slot)) throw problem(404, '机器人实例不存在');
    if (req.method === 'GET' && reads.has(action)) return reads.get(action)(slot, query);
    if (req.method !== 'POST') throw problem(405, '操作方式无效');
    if (changing.has(slot)) throw problem(409, '此实例正在执行其他操作，请稍后重试');
    const write = writes.get(action);
    if (!write) throw problem(404, '未找到操作');
    changing.add(slot);
    try { return await write(slot, data); }
    finally { changing.delete(slot); }
  };
}

function route(label, method, handle, options = {}) {
  const segments = label.split('/').map(part => part.startsWith(':') ? '([^/]+)' : RegExp.escape(part));
  return { label, pattern: new RegExp('^' + segments.join('/') + '$'), method, handle, ...options };
}

const registrationWorker = ['altcha-worker.js', 'text/javascript'];
const echoLogo = ['echo-logo.svg', 'image/svg+xml', ['GET', 'HEAD']];
const healthMethods = ['GET', 'HEAD'];
const healthRoute = route('/healthz', undefined, ({ req, res }) => {
  if (!healthMethods.includes(req.method)) {
    res.setHeader('Allow', healthMethods.join(', '));
    throw problem(405, '健康检查仅支持 GET 和 HEAD');
  }
  return { status: 'ok' };
}, { access: 'public', quiet: healthMethods });

function invokeRoute(request) {
  const { route: matched, req } = request;
  if (!matched?.handle || (matched.method && matched.method !== req.method)) throw problem(404, '未找到接口');
  return matched.handle(request);
}

function matchRoute(entries, path) {
  for (const entry of entries) {
    const match = entry.pattern.exec(path);
    if (match) return { route: entry, params: match.slice(1) };
  }
  return {};
}

function errorBody(error) {
  const message = error.status ? error.message : '后台暂时无法完成操作，请检查数据库和服务状态';
  if (error.status !== 422 || !error.details) return { message };
  const { field, candidateIndex, candidateId } = error.details;
  return { message, field, candidateIndex, candidateId };
}

function httpServer(assets, files, routes, { server = createServer(), knowledge, auth }) {
  const entries = [healthRoute, ...routes, route('/v1/(知识库)', undefined,
    knowledge && (({ req, res, url }) => knowledge.manage(req, res, url)), { pattern: /^\/v1\//, rawBody: true })];
  return server.on('request', (req, res) => {
    const url = URL.parse(req.url, 'http://localhost');
    const path = url?.pathname;
    const { route: matched, params } = matchRoute(entries, path);
    const asset = Object.hasOwn(files, path) ? files[path] : undefined;
    const file = (asset?.[2] ?? ['GET']).includes(req.method) ? asset : undefined;
    const label = file || matched?.quiet?.includes(req.method) ? undefined
      : matched?.label ?? (path?.startsWith('/api/') ? '/api/(未匹配)' : '(未匹配)');
    return withAccessLog(req, res, label, async () => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('Content-Security-Policy', "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; img-src 'self' blob:");
      try {
        if (!url) throw new TypeError('无效的请求 URL');
        if (file) {
          const [name, type] = file;
          res.setHeader('Content-Type', type.startsWith('text/') ? type + '; charset=utf-8' : type);
          return res.end(await readFile(join(assets, name)));
        }
        const request = { req, res, url, route: matched, query: url.searchParams, params };
        const value = await dispatch(request, auth);
        if (res.writableEnded || res.destroyed) return;
        request.viewer?.assertLive();
        res.setHeader('Content-Type', Buffer.isBuffer(value) ? 'image/png' : 'application/json; charset=utf-8');
        res.end(Buffer.isBuffer(value) ? value : JSON.stringify(value ?? { ok: true }));
      } catch (error) {
        res.writeHead(error.status || 500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(errorBody(error)));
      }
    });
  });
}

const mutating = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);

async function dispatch(request, auth) {
  const { req, route: matched } = request;
  if (!matched?.handle) throw problem(404, '未找到接口');
  if (matched === healthRoute) return invokeRoute(request);
  if (mutating.has(req.method) && !['http://', 'https://'].some(scheme => req.headers.origin === scheme + req.headers.host)) {
    throw problem(403, '请从同一站点提交请求');
  }
  if (matched.access !== 'public') {
    if (!auth) throw problem(401, '请登录账号');
    request.account = await auth.require(req, matched.access !== 'account');
    if (matched.chatSession) request.viewer = request.account[accountSession];
  }
  const maxBytes = matched.label.startsWith('/api/model') ? 64000 : 16000;
  if (req.method === 'POST' && !matched.rawBody) request.data = await input(req, maxBytes);
  request.viewer?.assertLive();
  return invokeRoute(request);
}

function accountRoutes(auth) {
  if (!auth) return [];
  return [
    route('/api/login', 'POST', ({ req, res, data }) => auth.login(req, res, data), { access: 'public' }),
    route('/api/logout', 'POST', ({ req, res }) => auth.logout(req, res), { access: 'public', rawBody: true }),
    route('/api/register/challenge', 'GET', ({ req }) => auth.registrationChallenge(req), { access: 'public' }),
    route('/api/register/code', 'POST', ({ req, data }) => auth.requestCode(req, data), { access: 'public' }),
    route('/api/register', 'POST', ({ req, data }) => auth.register(req, data), { access: 'public' }),
    route('/api/me', 'GET', ({ account }) => account, { access: 'account' }),
    route('/api/me/profile', undefined, request => accountProfile(auth, request), { access: 'account' }),
    route('/api/me/avatar', undefined, request => accountAvatar(auth, request), { access: 'account', rawBody: true }),
    route('/api/me/password', 'POST', ({ req, res, account, data }) => auth.changePassword(req, res, account, data), { access: 'account' }),
  ];
}

export function accountNavigation(adminPort, chatPort) {
  const localAuthorities = [adminPort, chatPort].filter(port => port !== undefined).map(port => `localhost:${port}`);
  return authority => {
    const hostname = localAuthorities.includes(authority) ? 'localhost' : host;
    return {
      adminUrl: `http://${hostname}:${adminPort}/admin`,
      chatUrl: chatPort === undefined ? null : `http://${hostname}:${chatPort}/`,
    };
  };
}

function navigationRoute(navigation) {
  return route('/api/auth/config', 'GET', navigation && (({ req }) => navigation(req.headers.host)), { access: 'public' });
}

function chatRoutes(store, channel) {
  const chat = (store || channel) && webChat(store, channel);
  const jobs = chat?.jobs;
  const accountAccess = { access: 'account', chatSession: true };
  const durable = query => query.get('lifecycle') === 'durable';
  const action = (method, suffix, handle) => route(`/api/chat/requests/:id${suffix}`, method, jobs && (async context => {
    if (!isUuid(context.params[0])) throw problem(422, '请求编号无效。');
    await jobs.recover();
    return handle(context.account.id, context.params[0], context.req, context.res, context.viewer);
  }), { ...accountAccess, rawBody: true });
  return [
    route('/api/chat', undefined, store && (async ({ req, res, account, data, viewer }) => {
      if (req.method !== 'POST' && !(req.method === 'GET' && channel)) throw problem(405, '请从网页提交问题');
      await jobs?.recover();
      return chat(req, res, account.id, data, viewer);
    }), accountAccess),
    route('/api/chat/history', 'GET', channel?.transcript && (async ({ account, query }) => {
      await jobs?.recover();
      const thread = await channel.threads?.resolve(account.id, query.get('threadId') ?? undefined);
      if (jobs && durable(query)) {
        if (!query.has('threadId') && !await channel.threads.describe(account.id, thread)) return { history: [], requests: [] };
        return jobs.history(account.id, thread);
      }
      return { history: await channel.transcript(account.id, thread) };
    }), accountAccess),
    route('/api/chat/threads', undefined, channel?.threads && (async ({ req, account, query }) => {
      await jobs?.recover();
      if (req.method === 'GET') return { threads: await channel.threads.list(account.id, { durable: durable(query) }) };
      if (req.method === 'POST') return { thread: await channel.threads.create(account.id) };
      throw problem(405, '操作方式无效');
    }), accountAccess),
    action('GET', '', jobs?.status),
    action('GET', '/resume', jobs?.resume),
    action('POST', '/retry', jobs?.retry),
    action('POST', '/stop', jobs?.stop),
    route('/api/chat/threads/:id/pin', 'POST', jobs && (async ({ account, data, params: [id] }) => {
      await jobs.recover();
      const thread = await channel.threads.resolve(account.id, id);
      await channel.threads.requests.pin(account.id, thread, data.pinned);
      return { thread: await channel.threads.describe(account.id, thread) };
    }), accountAccess),
    route('/api/chat/threads/:id/delete', 'POST', jobs && (async ({ account, data, params: [id] }) => {
      await jobs.recover();
      const thread = await channel.threads.resolve(account.id, id);
      return jobs.remove(account.id, thread, data.confirmed);
    }), accountAccess),
  ];
}

export function chatServer({ store, assets, server, channel, auth, navigation }) {
  const files = {
    '/': ['chat.html', 'text/html'],
    '/chat.js': ['chat.js', 'text/javascript'],
    '/altcha-worker.js': registrationWorker,
    '/echo-logo.svg': echoLogo,
    '/chat.css': ['chat.css', 'text/css'],
    '/app.css': ['app.css', 'text/css'],
  };
  const routes = [navigationRoute(navigation), ...accountRoutes(auth), ...chatRoutes(store, channel)];
  return httpServer(assets, files, routes, { server, auth });
}

const knowledgeAllowed = [
  ['GET', /^library$/],
  ['GET', /^folders$/],
  ['POST', /^folders$/],
  ['PATCH', /^folders\/[0-9a-f]{32}$/],
  ['DELETE', /^folders\/[0-9a-f]{32}$/],
  ['GET', /^folders\/[0-9a-f]{32}\/delete-preview$/],
  ['POST', /^documents$/],
  ['POST', /^documents\/preflight$/],
  ['PATCH', /^documents\/[0-9a-f]{32}$/],
  ['PUT', /^documents\/[0-9a-f]{32}$/],
  ['DELETE', /^documents\/[0-9a-f]{32}$/],
  ['GET', /^documents\/[0-9a-f]{32}\/chunks\/page$/],
  ['GET', /^documents\/[0-9a-f]{32}\/source$/],
  ['GET', /^documents\/[0-9a-f]{32}\/location$/],
];

function knowledgeAdminRoute(knowledge) {
  return route('/api/knowledge/(管理)', undefined, knowledge?.admin && (({ req, res, url, params: [subpath] }) => {
    const allowed = knowledgeAllowed.some(([method, pattern]) => method === req.method && pattern.test(subpath));
    if (!allowed) throw problem(404, '未找到接口');
    return knowledge.admin(req, res, '/v1/' + subpath + url.search);
  }), { pattern: /^\/api\/knowledge\/(.+)$/, rawBody: true });
}

export function consoleServer({ fleet, store, accounts, auth, smtp, assets, provision, tracePool, server, includeChat, knowledge, navigation }) {
  const admin = ['index.html', 'text/html'];
  const files = {
    '/': admin, '/admin': admin, '/app.js': ['app.js', 'text/javascript'], '/app.css': ['app.css', 'text/css'],
    '/altcha-worker.js': registrationWorker,
    '/echo-logo.svg': echoLogo,
  };
  const routes = [
    ...chatRoutes(includeChat ? store : undefined, includeChat ? fleet?.web : undefined),
    navigationRoute(navigation),
    ...accountRoutes(auth),
    route('/api/admin/users', 'GET', accounts && (async () => ({ users: await accounts.list() }))),
    route('/api/bots', 'GET', () => Promise.all(fleet.ids.map(fleet.describe))),
    route('/api/bots/add', 'POST', provision && (({ data }) => provision.add(data.platform))),
    route('/api/bots/:slot/:action', undefined, instanceRoutes(fleet, store, provision)),
    route('/api/traces', 'GET', tracePool && (({ query }) => traceList(tracePool, query))),
    route('/api/traces/:traceId', 'GET', tracePool && (({ params: [traceId] }) => traceDetail(tracePool, traceId))),
    route('/api/traces/:traceId/events/:eventId/body', 'GET', tracePool &&
      (({ params: [traceId, id] }) => traceEventBody(tracePool, traceId, id))),
    route('/api/model', 'GET', async () => store.publicModel(await store.model())),
    route('/api/model/test', 'POST', ({ data }) => store.configure(data, false)),
    route('/api/model/save', 'POST', ({ data }) => store.configure(data, true)),
    route('/api/smtp', 'GET', smtp && (() => smtp.settings())),
    route('/api/smtp/save', 'POST', smtp && (({ data }) => smtp.save(data))),
    knowledgeAdminRoute(knowledge),
  ];
  return httpServer(assets, files, routes, { server, auth, knowledge });
}
