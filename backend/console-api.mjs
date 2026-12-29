import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { debugReview } from './review-debug.mjs';
import { problem } from './http-errors.mjs';
import { connectionRoutes, mcpRoutes } from './mcp-routes.mjs';
import { accountSession, credentialVersion } from './console-auth.mjs';
import { webChat } from './web-chat.mjs';
import { isUuid } from './web-threads.mjs';
import { accountAvatar, accountProfile } from './account-profile.mjs';
import { host } from './console-listener.mjs';
import { withAccessLog } from './http-access-log.mjs';
import { traceDetail, traceEventBody, traceList } from './trace-query.mjs';
import { temporaryAccessRoutes } from './temporary-access-routes.mjs';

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
  if (error.status === 409 && error.details?.code) return { message, code: error.details.code };
  if (error.details?.code?.startsWith('MCP_')) return { message, ...error.details };
  if (error.details?.code?.startsWith('TEMPORARY_')) return { message, code: error.details.code };
  if (error.status === 502 && error.details?.execution) return { message, ...error.details };
  if (error.status !== 422 || !error.details) return { message };
  const { field, candidateIndex, candidateId } = error.details;
  return { message, field, candidateIndex, candidateId };
}

function httpServer(assets, files, routes, { server = createServer(), knowledge, auth, chatCitationPage, chatCitationRedirect }) {
  const entries = [healthRoute, ...routes, route('/v1/(知识库)', undefined,
    knowledge && (({ req, res, url }) => knowledge.manage(req, res, url)), { pattern: /^\/v1\//, rawBody: true })];
  return server.on('request', (req, res) => {
    const url = URL.parse(req.url, 'http://localhost');
    const path = url?.pathname;
    const { route: matched, params } = matchRoute(entries, path);
    const citationPage = (chatCitationPage || chatCitationRedirect) && path === '/api/chat' && req.method === 'GET'
      && url.searchParams.has('citation') && req.headers.accept?.split(',').some(entry => {
        const [type, ...parameters] = entry.toLowerCase().split(';').map(value => value.trim());
        return type === 'text/html' && !parameters.some(parameter => /^q=0(?:\.0+)?$/.test(parameter));
      });
    const asset = citationPage ? chatCitationPage : Object.hasOwn(files, path) ? files[path] : undefined;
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
        if (citationPage && chatCitationRedirect) {
          return res.writeHead(302, { Location: '/?' + url.searchParams.toString() }).end();
        }
        if (file) {
          const [name, type, , optional] = file;
          const content = await readFile(join(assets, name)).catch(error => {
            if (optional && ['ENOENT', 'ENOTDIR', 'EISDIR'].includes(error.code)) throw problem(404, '未找到接口');
            throw error;
          });
          res.setHeader('Content-Type', type.startsWith('text/') ? type + '; charset=utf-8' : type);
          return res.end(content);
        }
        const request = { req, res, url, route: matched, query: url.searchParams, params };
        const value = await dispatch(request, auth);
        if (res.writableEnded || res.destroyed) return;
        request.viewer?.assertLive();
        res.setHeader('Content-Type', Buffer.isBuffer(value) ? 'image/png' : 'application/json; charset=utf-8');
        res.end(Buffer.isBuffer(value) ? value : JSON.stringify(value ?? { ok: true }));
      } catch (error) {
        if (res.destroyed || res.writableEnded) return;
        if (res.headersSent) return res.end();
        if (matched?.onError?.(req, res)) return;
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
    const probe = req.method === 'GET' &&
      (matched.label === '/api/me' || (matched.label === '/api/chat' && !request.query.has('citation')));
    request.account = await auth.require(req, !['account', 'demo'].includes(matched.access), !probe);
    const temporary = request.account.temporaryAccess;
    if ((temporary && !matched.temporary && matched.access !== 'demo') ||
        (matched.access === 'demo' && request.account.role !== 'admin' && temporary?.role !== 'demo_admin')) {
      throw problem(403, '当前账号无权使用此功能。');
    }
    if (request.account.mustChangePassword && !matched.allowTemporaryPassword) {
      throw problem(403, '请先更改临时密码。');
    }
    if (matched.chatSession || temporary) request.viewer = request.account[accountSession];
  }
  const maxBytes = matched.label.startsWith('/api/model') || matched.label.startsWith('/api/mcp') ? 64000 : 16000;
  if (!matched.rawBody && (req.method === 'POST' || (req.method === 'PATCH' && matched.method === 'PATCH'))) {
    request.data = await input(req, maxBytes);
  }
  request.viewer?.assertLive();
  return invokeRoute(request);
}

function accountRoutes(auth) {
  if (!auth) return [];
  const passwordAccess = { access: 'account', allowTemporaryPassword: true };
  return [
    route('/api/login', 'POST', ({ req, res, data }) => {
      if (auth.redeemTemporary && Object.hasOwn(data, 'code')) return auth.redeemTemporary(req, res, data);
      return auth.login(req, res, data);
    }, { access: 'public' }),
    route('/api/logout', 'POST', ({ req, res }) => auth.logout(req, res), { access: 'public', rawBody: true }),
    route('/api/register/challenge', 'GET', ({ req }) => auth.registrationChallenge(req), { access: 'public' }),
    route('/api/register/code', 'POST', ({ req, data }) => auth.requestCode(req, data), { access: 'public' }),
    route('/api/register', 'POST', ({ req, data }) => auth.register(req, data), { access: 'public' }),
    route('/api/me', 'GET', ({ account }) => account, { ...passwordAccess, temporary: true }),
    route('/api/me/profile', undefined, request => {
      if (request.account.temporaryAccess && request.req.method !== 'GET') throw problem(403, '临时账号不可修改资料。');
      return accountProfile(auth, request);
    }, { access: 'account', temporary: true }),
    route('/api/me/avatar', undefined, request => {
      if (request.account.temporaryAccess && request.req.method !== 'GET') throw problem(403, '临时账号不可修改头像。');
      return accountAvatar(auth, request);
    }, { access: 'account', rawBody: true, temporary: true }),
    route('/api/me/password', 'POST', ({ req, res, account, data }) => auth.changePassword(req, res, account, data), passwordAccess),
  ];
}

function accountId(id) {
  if (!isUuid(id)) throw problem(422, '账号编号无效。');
  return id.toLowerCase();
}

function eventCursor(value) {
  if (value === null) return null;
  if (!/^[A-Za-z0-9_-]{48}$/u.test(value)) throw problem(422, '账号事件游标无效。');
  const id = Buffer.from(value, 'base64url').toString('utf8');
  if (!isUuid(id)) throw problem(422, '账号事件游标无效。');
  return id;
}

async function accountEvents(accounts, id, query) {
  const count = query.get('limit') ?? '20';
  if (!/^[1-9][0-9]?$/u.test(count)) throw problem(422, '每页事件数须在 1–50 之间。');
  const limit = Number(count);
  if (limit > 50) throw problem(422, '每页事件数须在 1–50 之间。');
  const rows = await accounts.events(id, eventCursor(query.get('before')), limit);
  const events = rows.slice(0, limit);
  const nextCursor = rows.length > limit ? Buffer.from(events.at(-1).id).toString('base64url') : null;
  return { events, nextCursor };
}

function adminAccountRoutes(accounts, auth) {
  if (!accounts) return [];
  const path = '/api/admin/users';
  return [
    route(path, 'GET', async () => ({ users: await accounts.list() })),
    route(path + '/:id/events', 'GET', ({ params: [id], query }) => accountEvents(accounts, accountId(id), query)),
    route(path + '/:id', 'PATCH', async ({ params: [id], account, data }) => {
      const valid = ['admin', 'user'].includes(data.role) || ['active', 'disabled'].includes(data.status);
      if (Object.keys(data).length !== 1 || !valid) throw problem(422, '请单独提交有效的账号角色或状态。');
      return { user: await auth.changeAccess(account, accountId(id), data) };
    }),
    route(path + '/:id/reset-password', 'POST', async ({ params: [id], account, data }) => {
      if (Object.keys(data).length !== 1) throw problem(422, '请仅提交临时密码。', { field: 'temporaryPassword' });
      await auth.resetPassword(account, accountId(id), data.temporaryPassword);
      return { ok: true };
    }),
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

function navigationRoute(navigation, travelDemo) {
  return route('/api/auth/config', 'GET', navigation && (({ req }) => ({
    ...navigation(req.headers.host), travelDemo,
  })), { access: 'public' });
}

function travelApprovalRoutes(store) {
  const access = { access: 'account', chatSession: true };
  return [
    route('/api/travel/approvals', 'GET', store && (async ({ account, query }) => {
      const { travelApprovalInbox } = await import('./web-travel.mjs');
      return travelApprovalInbox(store.knowledge, account, query);
    }), access),
    route('/api/travel/approvals/:number', 'GET', store && (async ({ account, params: [number] }) => {
      const { travelApprovalDetail } = await import('./web-travel.mjs');
      return travelApprovalDetail(store.knowledge, account, number);
    }), access),
    route('/api/travel/approvals/:number/approve', 'POST', store && (async ({ account, params: [number], data, res }) => {
      const { approveTravelDraft } = await import('./web-travel.mjs');
      const result = await approveTravelDraft(store.knowledge, account, number, data);
      if (result.status === 'pending') res.statusCode = 202;
      return result;
    }), access),
  ];
}

function travelRequestRoutes(store, jobs) {
  const access = { access: 'account', chatSession: true };
  const base = '/api/chat/requests/:id/travel';
  return [
    route(base, 'GET', jobs && (async ({ account, params: [id] }) => {
      if (!isUuid(id)) throw problem(422, '请求编号无效。');
      const { readTravelCheckpoint } = await import('./travel-checkpoint.mjs');
      return readTravelCheckpoint(store.pool, account.id, id);
    }), access),
    route(base + '/draft', 'GET', jobs && (async ({ account, params: [id] }) => {
      if (!isUuid(id)) throw problem(422, '请求编号无效。');
      const { reviewTravelDraft } = await import('./web-travel.mjs');
      return reviewTravelDraft(store.knowledge, account.id, id.toLowerCase());
    }), access),
    ...['confirm', 'withdraw', 'revise'].map(decision => route(`${base}/draft/${decision}`, 'POST', jobs &&
      (async ({ account, params: [id], data }) => {
        if (!isUuid(id)) throw problem(422, '请求编号无效。');
        const { actOnTravelDraft } = await import('./web-travel.mjs');
        return actOnTravelDraft(store.knowledge, account, id.toLowerCase(), decision, data);
      }), access)),
    route(base + '/resume', 'POST', jobs && (async ({ account, params: [id], data, req, res, viewer }) => {
      if (!isUuid(id)) throw problem(422, '请求编号无效。');
      const { travelResumeInput } = await import('./travel-resume.mjs');
      const event = travelResumeInput(data);
      await jobs.recover();
      return jobs.resumeTravel(account.id, id, event, req, res, viewer);
    }), access),
  ];
}

function chatRoutes(store, channel) {
  const travelDemo = store?.knowledge?.travelDemo === true;
  const chat = (store || channel) && webChat(store, channel, travelDemo);
  const jobs = chat?.jobs;
  const accountAccess = { access: 'account', chatSession: true, temporary: true };
  const durable = query => query.get('lifecycle') === 'durable';
  const action = (method, suffix, handle) => route(`/api/chat/requests/:id${suffix}`, method, jobs && (async context => {
    if (!isUuid(context.params[0])) throw problem(422, '请求编号无效。');
    if (method === 'GET') await jobs.recoverRead(context.account.id, { requestId: context.params[0] });
    else await jobs.recover();
    return handle(context.account.id, context.params[0], context.req, context.res, context.viewer, context.account[credentialVersion]);
  }), { ...accountAccess, rawBody: true });
  return [
    ...connectionRoutes(route, store?.mcp?.connections),
    ...(travelDemo ? [...travelApprovalRoutes(store), ...travelRequestRoutes(store, jobs)] : []),
    route('/api/chat', undefined, store && (async ({ req, res, account, data, viewer, query }) => {
      if (req.method === 'GET' && query.has('citation')) {
        const ref = /^([0-9a-f]{32}):([1-9][0-9]{0,8})$/.exec(query.get('citation'));
        if (!store.knowledge?.citation || !ref) throw problem(404, '未找到资料片段');
        return store.knowledge.citation(req, res, `/v1/documents/${ref[1]}/chunks/${ref[2]}`, viewer, account.temporaryAccess && account.id);
      }
      if (req.method !== 'POST' && !(req.method === 'GET' && channel)) throw problem(405, '请从网页提交问题');
      return chat(req, res, account.id, data, viewer, account[credentialVersion]);
    }), accountAccess),
    route('/api/chat/history', 'GET', channel?.transcript && (async ({ account, query }) => {
      await jobs?.recoverRead(account.id, { threadId: query.get('threadId')?.toLowerCase() ?? 'legacy' });
      const thread = await channel.threads?.resolve(account.id, query.get('threadId') ?? undefined);
      if (jobs && durable(query)) {
        if (!query.has('threadId') && !await channel.threads.describe(account.id, thread)) return { history: [], requests: [] };
        return jobs.history(account.id, thread);
      }
      return { history: await channel.transcript(account.id, thread) };
    }), accountAccess),
    route('/api/chat/threads', undefined, channel?.threads && (async ({ req, account, query }) => {
      if (req.method === 'GET') {
        await jobs?.recoverRead(account.id);
        return { threads: await channel.threads.list(account.id, { durable: durable(query) }) };
      }
      if (req.method === 'POST') {
        await jobs?.recover();
        return { thread: await channel.threads.create(account.id) };
      }
      throw problem(405, '操作方式无效');
    }), accountAccess),
    action('GET', '', jobs?.status),
    route('/api/chat/requests/:id/action', undefined, jobs?.action && (({ account, params: [id], data, req, res, viewer }) => {
      if (!isUuid(id)) throw problem(422, '请求编号无效。');
      const version = account[credentialVersion];
      if (req.method === 'GET') return jobs.action(account.id, id.toLowerCase(), viewer, version);
      if (req.method !== 'POST') throw problem(405, '操作方式无效。');
      return jobs.decideAction(account.id, id.toLowerCase(), data, req, res, viewer, version);
    }), accountAccess),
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
  const travelDemo = store?.knowledge?.travelDemo === true;
  const files = {
    '/': ['chat.html', 'text/html'],
    '/chat.js': ['chat.js', 'text/javascript'],
    '/altcha-worker.js': registrationWorker,
    '/echo-logo.svg': echoLogo,
    '/chat.css': ['chat.css', 'text/css'],
    '/app.css': ['app.css', 'text/css'],
    ...(travelDemo && assets && {
      '/chat-travel-demo.js': ['chat-travel-demo.js', 'text/javascript', ['GET'], true],
      '/chat-travel.css': ['chat-travel.css', 'text/css', ['GET'], true],
    }),
  };
  const routes = [navigationRoute(navigation, travelDemo), ...accountRoutes(auth), ...chatRoutes(store, channel)];
  return httpServer(assets, files, routes, { server, auth, chatCitationPage: files['/'] });
}

const knowledgeAllowed = [
  ['GET', /^library$/],
  ['POST', /^library\/batch\/(?:move|delete-preview|delete)$/],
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

async function embeddingMetadata(knowledge, res) {
  const connection = new AbortController();
  const disconnect = () => connection.abort();
  res.once('close', disconnect);
  if (res.destroyed) disconnect();
  try {
    const { model, enabled } = await knowledge.embeddingMetadata(connection.signal);
    if (typeof model === 'string' && typeof enabled === 'boolean' && (!enabled || model.trim())) return { model, enabled };
  } catch (error) {
    if (error?.status === 401 || error?.status === 403) throw problem(403, '当前没有向量模型读取权限。');
    if (error?.status === 429) throw problem(429, '向量模型配置读取过于频繁，请稍后重试');
  } finally {
    res.off('close', disconnect);
  }
  throw problem(503, '向量模型配置暂时不可用，请稍后重试');
}

export function consoleServer({
  fleet, store, accounts, auth, smtp, assets, provision, tracePool, server, includeChat, knowledge, navigation, temporaryAccess,
}) {
  const admin = ['index.html', 'text/html'];
  const files = {
    '/': admin, '/admin': admin, '/app.js': ['app.js', 'text/javascript'], '/app.css': ['app.css', 'text/css'],
    '/altcha-worker.js': registrationWorker,
    '/echo-logo.svg': echoLogo,
  };
  const routes = [
    ...chatRoutes(includeChat ? store : undefined, includeChat ? fleet?.web : undefined),
    navigationRoute(navigation, (knowledge ?? store?.knowledge)?.travelDemo === true),
    ...accountRoutes(auth),
    ...adminAccountRoutes(accounts, auth),
    ...temporaryAccessRoutes(route, temporaryAccess, auth),
    ...mcpRoutes(route, store?.mcp?.admin),
    route('/api/bots', 'GET', () => Promise.all(fleet.ids.map(fleet.describe))),
    route('/api/bots/add', 'POST', provision && (({ data }) => provision.add(data.platform))),
    route('/api/bots/:slot/:action', undefined, instanceRoutes(fleet, store, provision)),
    route('/api/demo/config', 'GET', temporaryAccess && (async () => ({
      modelMode: (await store.model()).mode, knowledge: Boolean(store.knowledge?.evidence),
      workflows: ['chat', 'knowledge', 'preferences', 'reminders', 'tasks'],
    })), { access: 'demo' }),
    route('/api/traces', 'GET', tracePool && (({ account, query }) =>
      traceList(tracePool, query, account.temporaryAccess ? account.id : null)), { access: 'demo' }),
    route('/api/traces/:traceId', 'GET', tracePool && (({ account, params: [traceId] }) =>
      traceDetail(tracePool, traceId, account.temporaryAccess ? account.id : null)), { access: 'demo' }),
    route('/api/traces/:traceId/events/:eventId/body', 'GET', tracePool &&
      (({ params: [traceId, id] }) => traceEventBody(tracePool, traceId, id))),
    route('/api/model', 'GET', async () => store.publicModel(await store.model())),
    route('/api/model/embedding', 'GET', ({ res }) => embeddingMetadata(knowledge ?? store?.knowledge, res), { rawBody: true }),
    route('/api/model/review/debug', 'POST', ({ data }) => debugReview(data)),
    route('/api/model/test', 'POST', ({ data }) => store.configure(data, false)),
    route('/api/model/save', 'POST', ({ data }) => store.configure(data, true)),
    route('/api/smtp', 'GET', smtp && (() => smtp.settings())),
    route('/api/smtp/save', 'POST', smtp && (({ data }) => smtp.save(data))),
    knowledgeAdminRoute(knowledge),
  ];
  return httpServer(assets, files, routes, { server, auth, knowledge, chatCitationRedirect: includeChat });
}
