import { context } from 'esbuild';
import { createServer, request } from 'node:http';
import { readFile } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { apiPort, apps, host, listenFixed, shellLog } from '../local-dev.mjs';
import {
  bundleOptions, ECHO_LOGO_SOURCE, ECHO_LOGO_URL,
  optionalTravelEntryPoints, travelDemoBundleOptions,
} from './bundle-options.mjs';

const altchaWorkerPath = fileURLToPath(import.meta.resolve('altcha/workers/pbkdf2'));
const echoLogoPath = new URL(ECHO_LOGO_SOURCE, import.meta.url);

const [flag, name, ...rest] = process.argv.slice(2);
if (flag !== '--app' || !Object.hasOwn(apps, name) || rest.length) {
  console.error('用法：npm --prefix frontend run dev -- --app admin|chat');
  process.exit(1);
}

const { label, page, port } = apps[name];
const source = `${label}前端`;
const entries = bundleOptions.entryPoints.filter(file => name === 'chat' || !file.startsWith('src/chat.'));
const types = { '.js': 'text/javascript', '.css': 'text/css' };
const chatApiPaths = new Set([
  '/api/chat', '/api/chat/history', '/api/chat/threads', '/api/travel/approvals',
  '/api/me', '/api/me/profile', '/api/me/avatar', '/api/me/password',
  '/api/me/mcp', '/api/me/mcp/oauth/callback', '/api/me/mcp/oauth/finish',
  '/api/login', '/api/logout',
  '/api/register', '/api/register/challenge', '/api/register/code', '/api/auth/config',
]);
const chatApiPatterns = [
  /^\/api\/me\/mcp\/[a-f0-9-]+\/(?:connect|revoke|oauth)$/i,
  /^\/api\/chat\/requests\/[^/]+(?:\/(?:action|resume|retry|stop|travel(?:\/(?:resume|draft(?:\/(?:confirm|withdraw|revise))?))?))?$/,
  /^\/api\/chat\/threads\/[^/]+\/(?:pin|delete)$/,
  /^\/api\/travel\/approvals\/[^/]+(?:\/approve)?$/,
];

function isAllowedChatApiPath(path) {
  return chatApiPaths.has(path) || chatApiPatterns.some(pattern => pattern.test(path));
}
let coreFiles = new Map();
let travelFiles = new Map();
let build;
let travelBuild;

function proxy(req, res, fallback) {
  const upstream = request({
    hostname: host, port: apiPort, path: req.url, method: req.method, headers: req.headers,
  }, reply => {
    if (fallback && reply.statusCode === 404) {
      reply.resume();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(fallback);
    }
    res.writeHead(reply.statusCode, reply.headers);
    reply.on('error', error => res.destroy(error));
    reply.pipe(res);
  });
  upstream.on('error', error => {
    if (res.destroyed || res.headersSent) return res.destroy(error);
    if (fallback) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(fallback);
    }
    shellLog('ERROR', source, `后端 ${host}:${apiPort} 请求失败（${error.code ?? '代理错误'}）`);
    res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ message: '后端暂时不可用，请检查后端终端' }));
  });
  res.on('close', () => upstream.destroy());
  req.pipe(upstream);
}

const server = createServer(async (req, res) => {
  if (req.headers.host !== `${host}:${port}` && req.headers.host !== `localhost:${port}`) {
    return res.writeHead(403).end();
  }
  if (!req.url.startsWith('/') || req.url.startsWith('//')) return res.writeHead(400).end();
  const path = req.url.split('?', 1)[0];
  if (name === 'chat' && path.startsWith('/api/') && !isAllowedChatApiPath(path)) return res.writeHead(404).end();
  if (path === '/api/auth/config' && req.method === 'GET') {
    const reqHost = (req.headers.host || `${host}:${port}`).split(':', 1)[0];
    return proxy(req, res, JSON.stringify({
      chatUrl: `http://${reqHost}:${apps.chat.port}/`,
      adminUrl: `http://${reqHost}:${apps.admin.port}/admin`,
      travelDemo: false,
    }));
  }
  if (path.startsWith('/api/') || path === '/healthz') return proxy(req, res);
  if (req.method !== 'GET' && req.method !== 'HEAD') return res.writeHead(405).end();
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  try {
    if (path === '/' || (name === 'admin' && (path === '/admin' || path === '/admin/'))) {
      const html = await readFile(new URL(page, import.meta.url));
      return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
    }
    if (path === '/card-preview' || path === '/card-preview.html') {
      const html = await readFile(new URL('card-preview.html', import.meta.url));
      return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
    }
    if (path === '/altcha-worker.js') {
      const worker = await readFile(altchaWorkerPath);
      return res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' }).end(worker);
    }
    if (path === ECHO_LOGO_URL) {
      const logo = await readFile(echoLogoPath);
      res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8' });
      return res.end(req.method === 'HEAD' ? undefined : logo);
    }
    const asset = coreFiles.get(path) ?? travelFiles.get(path);
    if (asset) {
      return res.writeHead(200, { 'Content-Type': types[extname(path)] + '; charset=utf-8' }).end(asset);
    }
    res.writeHead(404).end();
  } catch {
    shellLog('ERROR', source, `无法读取 ${page}`);
    res.writeHead(500).end();
  }
});

try {
  await listenFixed(server, port);
  const collect = target => ({
    name: 'dev-assets',
    setup(builder) {
      builder.onEnd(result => {
        if (result.errors.length) return;
        const next = new Map(result.outputFiles.map(file => ['/' + basename(file.path), file.contents]));
        if (target === 'travel') travelFiles = next;
        else coreFiles = next;
      });
    },
  });
  build = await context({
    ...bundleOptions, entryPoints: entries, write: false, logLevel: 'info',
    plugins: [collect('core')],
  });
  await build.rebuild();
  await build.watch();
  const travelEntries = name === 'chat' ? optionalTravelEntryPoints() : [];
  if (travelEntries.length) {
    const opts = travelDemoBundleOptions({ entryPoints: travelEntries });
    travelBuild = await context({
      ...opts, write: false, logLevel: 'info',
      plugins: [...opts.plugins, collect('travel')],
    });
    await travelBuild.rebuild();
    await travelBuild.watch();
  }
  shellLog('INFO', source, `http://${host}:${port}/，API 代理到 http://${host}:${apiPort}`);
} catch (error) {
  shellLog('ERROR', source, error.message);
  await build?.dispose();
  await travelBuild?.dispose();
  server.close();
  process.exitCode = 1;
}
