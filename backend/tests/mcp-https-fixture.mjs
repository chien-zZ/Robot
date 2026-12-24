import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import https from 'node:https';
import { join } from 'node:path';

const hostname = 'mcp.example.org';
const defaultPin = '93.184.215.14';
let credentials;

function loopbackCredentials() {
  // The server-switch test also connects to this listener as other.example.org.
  const san = `subjectAltName=DNS:${hostname},DNS:other.example.org`;
  // Supply our own config on stdin and collect both PEM blocks from stdout only.
  const args = [
    'req', '-config', '-', '-x509', '-days', '1', '-subj', `/CN=${hostname}`,
    '-addext', san, '-newkey', 'ec',
    '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', '-',
  ];
  const options = { input: '[req]\ndistinguished_name=dn\n[dn]\n', encoding: 'utf8', windowsHide: true };
  let result = spawnSync('openssl', args, options);
  if (result.error?.code === 'ENOENT' && process.platform === 'win32') {
    const git = spawnSync('git', ['--exec-path'], { encoding: 'utf8', windowsHide: true });
    if (git.status === 0 && git.stdout.trim()) {
      result = spawnSync(join(git.stdout.trim(), '../../bin/openssl.exe'), args, options);
    }
  }
  if (result.status !== 0) {
    throw Error(`MCP HTTPS tests require OpenSSL with req -addext on PATH or in Git for Windows (${result.error?.code ?? result.status})`);
  }
  const boundary = result.stdout.indexOf('-----BEGIN CERTIFICATE-----');
  if (boundary <= 0) throw Error('OpenSSL did not return a key and certificate for the MCP HTTPS fixture');
  return { key: result.stdout.slice(0, boundary), cert: result.stdout.slice(boundary) };
}

export function replyMcp(res, { id, method }, result, { sessionId = 'fixture-session', sse = false, open = false } = {}) {
  if (method === 'notifications/initialized') return res.writeHead(202, { 'content-length': 0 }).end();
  if (method === 'initialize') {
    if (sessionId) res.setHeader('mcp-session-id', sessionId);
    result = { protocolVersion: '2025-06-18' };
  }
  const json = JSON.stringify({ jsonrpc: '2.0', id, result });
  res.setHeader('content-type', sse ? 'text/event-stream' : 'application/json');
  if (open) return res.write(`data: ${json}\r\n\r\n`);
  return res.end(sse ? `data: ${json}\r\n\r\n` : json);
}

export async function httpsMcpFixture(t, respond, { trust = true, stallTls = false } = {}) {
  credentials ??= loopbackCredentials();
  const { key, cert } = credentials;
  const posts = [], connections = new Set(), failures = [];
  let opened = 0;
  const server = https.createServer({ key, cert, ...(stallTls && { SNICallback() {} }) }, async (req, res) => {
    try {
      const packet = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
      posts.push({ ...packet, headers: req.headers, socket: req.socket.remotePort });
      await respond(req, res, packet);
    } catch (error) {
      failures.push(error);
      res.destroy();
    }
  });
  server.on('connection', socket => {
    opened++;
    connections.add(socket);
    socket.once('close', () => connections.delete(socket));
  });
  server.listen(0, '127.0.0.1');
  t.after(async () => {
    const stopped = once(server, 'close');
    server.close();
    for (const socket of connections) socket.destroy();
    await stopped;
    assert.deepEqual(failures, []);
  });
  await once(server, 'listening');
  const port = server.address().port;
  const target = { id: 'fixture', endpoint: `https://${hostname}:${port}/mcp`, revision: 1,
    auth_mode: 'none', connect_ms: 500, execution_ms: 2000, result_bytes: 1024 };
  const pins = [];
  let dns = [defaultPin], unavailablePin;
  const network = { resolve: async () => dns.map(address => ({ address, family: 4 })) };
  const request = https.request;
  const connect = https.Agent.prototype.createConnection;
  t.mock.method(https, 'request', (url, options, callback) => {
    assert.equal(url.port, String(port));
    return request(url, { ...options, ...(trust && { ca: cert }) }, callback);
  });
  t.mock.method(https.Agent.prototype, 'createConnection', function (options, callback) {
    let pinned;
    // Translate only this fixture's validated public pin to the local TLS listener.
    const lookup = (host, flags, done) => options.lookup(host, flags, (error, answer) => {
      assert.ifError(error);
      pins.push(flags.all ? answer.map(item => item.address) : [answer]);
      pinned = flags.all ? answer[0].address : answer;
      if (pinned === unavailablePin?.address) {
        if (unavailablePin.stall) return;
        return done(Object.assign(Error('fixture pin unreachable'), { code: 'ECONNREFUSED' }));
      }
      done(null, flags.all ? [{ address: '127.0.0.1', family: 4 }] : '127.0.0.1', 4);
    });
    const socket = connect.call(this, { ...options, lookup }, callback);
    Object.defineProperty(socket, 'remoteAddress', { get: () => pinned });
    return socket;
  });
  return { target, network, posts, connections, pins, opened: () => opened, dns: addresses => { dns = addresses; },
    disablePin: (address, { stall = false } = {}) => { unavailablePin = { address, stall }; } };
}
