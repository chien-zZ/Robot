import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { problem } from './http-errors.mjs';
import { webChat } from './web-chat.mjs';
import { withAccessLog } from './http-access-log.mjs';
import { traceDetail, traceEventBody, traceList } from './trace-query.mjs';

function digest(value) { return createHash('sha256').update(value).digest(); }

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

function sessions(password) {
  const active = new Map();
  const failures = new Map();
  const cookie = (value, seconds) => 'robot_admin=' + value + '; HttpOnly; SameSite=Strict; Path=/; Max-Age=' + seconds;
  const token = req => (req.headers.cookie || '').match(/(?:^|; )robot_admin=([a-f0-9]{64})(?:;|$)/)?.[1];
  return {
    login(req, res, value) {
      const ip = req.socket.remoteAddress;
      const attempts = (failures.get(ip) || []).filter(time => time > Date.now() - 60000);
      if (attempts.length >= 8) throw problem(429, '尝试次数过多，请一分钟后重试');
      if (typeof value !== 'string' || !timingSafeEqual(digest(value), digest(password))) {
        failures.set(ip, [...attempts, Date.now()]);
        throw problem(401, '管理员口令错误');
      }
      failures.delete(ip);
      for (const [id, end] of active) if (end <= Date.now()) active.delete(id);
      const id = randomBytes(32).toString('hex');
      active.set(id, Date.now() + 8 * 3600000);
      res.setHeader('Set-Cookie', cookie(id, 28800));
    },
    require(req) {
      if (!(active.get(token(req)) > Date.now())) throw problem(401, '请登录管理员账号');
    },
    logout(req, res) {
      active.delete(token(req));
      res.setHeader('Set-Cookie', cookie('', 0));
    },
  };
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

function httpServer(assets, files, routes, { server = createServer(), knowledge, dispatch = invokeRoute }) {
  const entries = [healthRoute, ...routes, route('/v1/(知识库)', undefined,
    knowledge && (({ req, res, url }) => knowledge.manage(req, res, url)), { pattern: /^\/v1\//, access: 'raw' })];
  return server.on('request', (req, res) => {
    const url = URL.parse(req.url, 'http://localhost');
    const path = url?.pathname;
    const { route: matched, params } = matchRoute(entries, path);
    const file = req.method === 'GET' && Object.hasOwn(files, path) ? files[path] : undefined;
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
          res.setHeader('Content-Type', type + '; charset=utf-8');
          return res.end(await readFile(join(assets, name)));
        }
        const request = { req, res, url, route: matched, query: url.searchParams, params };
        if (matched?.access === 'raw' && matched.handle) return await invokeRoute(request);
        if (!path.startsWith('/api/') && matched?.access !== 'public') throw problem(404, '未找到页面');
        const value = await (matched?.access === 'public' ? invokeRoute(request) : dispatch(request));
        if (res.writableEnded || res.destroyed) return;
        res.setHeader('Content-Type', Buffer.isBuffer(value) ? 'image/png' : 'application/json; charset=utf-8');
        res.end(Buffer.isBuffer(value) ? value : JSON.stringify(value ?? { ok: true }));
      } catch (error) {
        res.writeHead(error.status || 500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(errorBody(error)));
      }
    });
  });
}

function chatRoute(store, channel) {
  const chat = store && webChat(store, channel);
  return route('/api/chat', undefined, chat && (async ({ req, res }) => {
    if (req.method === 'GET' && channel) return chat(req, res);
    if (req.method !== 'POST') throw problem(405, '请从网页提交问题');
    if (!['http://', 'https://'].some(scheme => req.headers.origin === scheme + req.headers.host)) {
      throw problem(403, '请从同一站点打开聊天页面');
    }
    return chat(req, res, await input(req));
  }), { access: 'public' });
}

export function chatServer({ store, assets, server, channel }) {
  const files = {
    '/': ['chat.html', 'text/html'],
    '/chat.js': ['chat.js', 'text/javascript'],
    '/chat.css': ['chat.css', 'text/css'],
    '/app.css': ['app.css', 'text/css'],
  };
  return httpServer(assets, files, [chatRoute(store, channel)], { server });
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

export function consoleServer({ fleet, store, password, assets, provision, tracePath, server, includeChat, knowledge }) {
  const auth = sessions(password);
  const files = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/app.css': ['app.css', 'text/css'] };
  const routes = [
    chatRoute(includeChat ? store : undefined, fleet?.web),
    route('/api/login', 'POST', ({ req, res, data }) => auth.login(req, res, data.password), { access: 'login' }),
    route('/api/logout', 'POST', ({ req, res }) => auth.logout(req, res)),
    route('/api/bots', 'GET', () => Promise.all(fleet.ids.map(fleet.describe))),
    route('/api/bots/add', 'POST', provision && (({ data }) => provision.add(data.platform))),
    route('/api/bots/:slot/:action', undefined, instanceRoutes(fleet, store, provision)),
    route('/api/traces', 'GET', tracePath && (({ query }) => traceList(tracePath, query))),
    route('/api/traces/:traceId', 'GET', tracePath && (({ params: [traceId] }) => traceDetail(tracePath, traceId))),
    route('/api/traces/:traceId/events/:eventId/body', 'GET', tracePath &&
      (({ params: [traceId, id] }) => traceEventBody(tracePath, traceId, id))),
    route('/api/model', 'GET', async () => store.publicModel(await store.model())),
    route('/api/model/test', 'POST', ({ data }) => store.configure(data, false)),
    route('/api/model/save', 'POST', ({ data }) => store.configure(data, true)),
    knowledgeAdminRoute(knowledge),
  ];
  const mutating = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);
  async function dispatch(request) {
    const { req, route: matched } = request;
    const writes = req.method === 'POST' || (matched?.rawBody && mutating.has(req.method));
    if (writes && req.headers.origin !== 'http://' + req.headers.host) throw problem(403, '请从本地管理页面提交');
    if (matched?.access !== 'login') auth.require(req);
    if (matched?.rawBody) return invokeRoute({ ...request, data: {} });
    const maxBytes = matched?.label?.startsWith('/api/model') ? 64000 : 16000;
    const data = req.method === 'POST' ? await input(req, maxBytes) : {};
    return invokeRoute({ ...request, data });
  }
  return httpServer(assets, files, routes, { server, dispatch, knowledge });
}
