import { context } from 'esbuild';
import { createServer, request } from 'node:http';
import { readFile } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { apiPort, apps, host, listenFixed, shellLog } from '../local-dev.mjs';
import { bundleOptions } from './bundle-options.mjs';

const [flag, name, ...rest] = process.argv.slice(2);
if (flag !== '--app' || !Object.hasOwn(apps, name) || rest.length) {
  console.error('用法：npm --prefix frontend run dev -- --app admin|chat');
  process.exit(1);
}

const { label, page, port } = apps[name];
const source = `${label}前端`;
const entries = bundleOptions.entryPoints.filter(file => name === 'chat' || !file.startsWith('src/chat.'));
const types = { '.js': 'text/javascript', '.css': 'text/css' };
let files = new Map();
let build;

function proxy(req, res) {
  const upstream = request({
    hostname: host, port: apiPort, path: req.url, method: req.method, headers: req.headers,
  }, reply => {
    res.writeHead(reply.statusCode, reply.headers);
    reply.on('error', error => res.destroy(error));
    reply.pipe(res);
  });
  upstream.on('error', error => {
    if (res.destroyed) return;
    shellLog('ERROR', source, `后端 ${host}:${apiPort} 请求失败（${error.code ?? '代理错误'}）`);
    if (res.headersSent) return res.destroy(error);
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
  if (name === 'chat' && path.startsWith('/api/') && path !== '/api/chat') return res.writeHead(404).end();
  if (path.startsWith('/api/') || path === '/healthz') return proxy(req, res);
  if (req.method !== 'GET' && req.method !== 'HEAD') return res.writeHead(405).end();
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  try {
    if (path === '/') {
      const html = await readFile(new URL(page, import.meta.url));
      return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
    }
    if (files.has(path)) {
      return res.writeHead(200, { 'Content-Type': types[extname(path)] + '; charset=utf-8' }).end(files.get(path));
    }
    res.writeHead(404).end();
  } catch {
    shellLog('ERROR', source, `无法读取 ${page}`);
    res.writeHead(500).end();
  }
});

try {
  await listenFixed(server, port);
  build = await context({
    ...bundleOptions, entryPoints: entries, write: false, logLevel: 'info',
    plugins: [{
      name: 'dev-assets',
      setup(builder) {
        builder.onEnd(result => {
          if (result.errors.length) return;
          files = new Map(result.outputFiles.map(file => ['/' + basename(file.path), file.contents]));
        });
      },
    }],
  });
  await build.rebuild();
  await build.watch();
  shellLog('INFO', source, `http://${host}:${port}/，API 代理到 http://${host}:${apiPort}`);
} catch (error) {
  shellLog('ERROR', source, error.message);
  await build?.dispose();
  server.close();
  process.exitCode = 1;
}
