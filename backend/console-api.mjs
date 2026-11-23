import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { problem } from './console-store.mjs';
import { webChat } from './web-chat.mjs';

function digest(value) { return createHash('sha256').update(value).digest(); }

async function input(req) {
  if (!/^application\/json\b/.test(req.headers['content-type'] || '')) throw problem(415, '需要 JSON 请求');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 16000) throw problem(413, '提交内容过长');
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
  async function route(req, path, data, query) {
    const [, , , slot, action] = path.split('/');
    if (!fleet.ids.includes(slot)) throw problem(404, '机器人实例不存在');
    if (action === 'qr' && req.method === 'GET') return fleet.qr(slot);
    if (action === 'directory' && req.method === 'GET') return fleet.directoryList(slot, query.get('account'), query.get('kind'));
    if (action === 'history' && req.method === 'GET') return fleet.transcript(slot, query.get('account'), query.get('kind'), query.get('target'));
    if (req.method !== 'POST') throw problem(405, '操作方式无效');
    if (action === 'login' && slot === fleet.wechat?.slot) { await fleet.wechat.login(); return { ok: true }; }
    if (action === 'delete' && provision) return provision.remove(slot, data);
    if (action === 'pause') {
      await store.pause(slot, fleet.accountKey(slot, data.account));
    } else if (action === 'authorize') {
      if (!data.account || (await fleet.current(slot)).account !== data.account) throw problem(409, '登录账号已改变，请刷新');
      await store.authorize(slot, fleet.accountKey(slot, data.account));
    } else if (action === 'toggle') {
      if (typeof data.enabled !== 'boolean') throw problem(422, '请选择开启或关闭');
      await fleet.requireTarget(slot, data.account, data.kind, data.target);
      await store.toggle(fleet.accountKey(slot, data.account), data.kind, data.target, data.enabled);
    } else if (action === 'clear-memory') {
      if (data.confirmed !== true) throw problem(422, '请确认清理记忆');
      await fleet.clearMemory(slot, data.account, data.kind, data.target);
    } else throw problem(404, '未找到操作');
    return { ok: true };
  }
  return async (req, path, data, query) => {
    if (req.method !== 'POST') return route(req, path, data, query);
    const slot = path.split('/')[3];
    if (changing.has(slot)) throw problem(409, '此实例正在执行其他操作，请稍后重试');
    changing.add(slot);
    try { return await route(req, path, data, query); }
    finally { changing.delete(slot); }
  };
}

export function consoleServer({ fleet, store, password, assets, provision, publicChat = false }) {
  const auth = sessions(password);
  const robot = instanceRoutes(fleet, store, provision);
  const files = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/app.css': ['app.css', 'text/css'] };
  const chat = publicChat && webChat(store);
  if (chat) Object.assign(files, { '/chat': ['chat.html', 'text/html'], '/chat.js': ['chat.js', 'text/javascript'], '/chat.css': ['chat.css', 'text/css'] });
  return createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; img-src 'self' blob:");
    try {
      const url = new URL(req.url, 'http://localhost');
      const path = url.pathname;
      if (req.method === 'GET' && Object.hasOwn(files, path)) {
        const [file, type] = files[path];
        res.setHeader('Content-Type', type + '; charset=utf-8');
        return res.end(await readFile(join(assets, file)));
      }
      if (!path.startsWith('/api/')) throw problem(404, '未找到页面');
      const post = req.method === 'POST';
      if (path === '/api/chat') {
        if (!chat) throw problem(404, '网页问答尚未开启');
        if (!post) throw problem(405, '请从网页提交问题');
        if (!['http://', 'https://'].some(scheme => req.headers.origin === scheme + req.headers.host)) {
          throw problem(403, '请从同一站点打开聊天页面');
        }
        const result = await chat(req, res, await input(req));
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        return res.end(JSON.stringify(result));
      }
      if (post && req.headers.origin !== 'http://' + req.headers.host) throw problem(403, '请从本地管理页面提交');
      if (path !== '/api/login') auth.require(req);
      const data = post ? await input(req) : {};
      let value;
      if (path === '/api/login' && post) auth.login(req, res, data.password);
      else if (path === '/api/logout' && post) auth.logout(req, res);
      else if (path === '/api/bots' && req.method === 'GET') value = await Promise.all(fleet.ids.map(fleet.describe));
      else if (path === '/api/bots/add' && post && provision) value = await provision.add(data.platform);
      else if (path === '/api/model' && req.method === 'GET') value = store.publicModel(await store.model());
      else if (['/api/model/test', '/api/model/save'].includes(path) && post) value = await store.configure(data, path.endsWith('/save'));
      else if (/^\/api\/bots\/[^/]+\/[^/]+$/.test(path)) value = await robot(req, path, data, url.searchParams);
      else throw problem(404, '未找到接口');
      res.setHeader('Content-Type', Buffer.isBuffer(value) ? 'image/png' : 'application/json; charset=utf-8');
      res.end(Buffer.isBuffer(value) ? value : JSON.stringify(value ?? { ok: true }));
    } catch (error) {
      res.writeHead(error.status || 500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ message: error.status ? error.message : '后台暂时无法完成操作，请检查数据库和服务状态' }));
    }
  });
}
