import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { readPublicUrl } from '../url-reader.mjs';

const url = 'https://public.example.org/notice';
const publicIp = { address: '93.184.215.14', family: 4 };
const resolve = async () => [publicIp];
const response = (statusCode, headers, body = '') => Object.assign(Readable.from([Buffer.from(body)]), { statusCode, headers });

test('公开网页读取固定已校验的地址，跟随跳转并提取标题及正文', async () => {
  const hosts = [];
  let charges = 0;
  const result = await readPublicUrl({ url }, {
    async resolve(host) {
      hosts.push(host);
      return [publicIp];
    },
    async requestPage(target, addresses) {
      assert.deepEqual(addresses, [publicIp]);
      if (target.hostname === 'public.example.org') return response(302, { location: 'https://notice.example.org/end' });
      const page = '<html><head><title>公告 &amp; 指南</title></head><body><nav>导航</nav><article><p>报名<b>截止</b></p>'
        + '<script>脚本</script><p>11 月 21 日</p></article></body></html>';
      return response(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' }, gzipSync(page));
    },
    takeDispatch() { charges++; },
  });
  assert.deepEqual(hosts, ['public.example.org', 'notice.example.org']);
  assert.equal(charges, 1);
  assert.deepEqual(result, {
    tool: 'read_url', ok: true, error: null,
    data: { url: 'https://notice.example.org/end', title: '公告 & 指南', text: '报名截止\n11 月 21 日', truncated: false },
  });
});

test('revocation after address resolution prevents the URL request and its charge', async () => {
  let revoked = false;
  const denied = Object.assign(Error('scope expired'), { status: 409 });
  await assert.rejects(readPublicUrl({ url }, {
    async resolve() { revoked = true; return [publicIp]; },
    async assertAccess() { if (revoked) throw denied; },
    requestPage: assert.fail, takeDispatch: assert.fail,
  }), denied);
});

test('本机、特殊地址、用户凭据、非网络协议及混合 DNS 地址均被拒绝', async () => {
  const privateAddr = { address: '172.20.4.7', family: 4 };
  const targets = ['http://127.0.0.1', 'https://localhost', 'http://[::1]', 'http://[::ffff:127.0.0.1]', 'http://198.18.0.2',
    'http://169.254.169.254', 'ftp://example.org', 'http://user:pass@example.org', url];
  let requests = 0, fallback = 0;
  for (const target of targets) {
    const r = await readPublicUrl({ url: target }, {
      resolve: async () => [publicIp, privateAddr],
      publicResolve: async () => { fallback++; return [publicIp]; },
      requestPage: async () => { requests++; return response(200, {}, 'bad'); },
    });
    assert.ok(r.error, target);
  }
  assert.equal(requests, 0);
  assert.equal(fallback, 0);
});

test('每一跳重新验证目的地址，混入私网地址时只发送初始请求', async () => {
  let requests = 0;
  const result = await readPublicUrl({ url }, {
    resolve: async host => host === 'public.example.org' ? [publicIp] : [{ address: '10.1.2.3', family: 4 }],
    requestPage: async () => { requests++; return response(301, { location: 'https://other.example.org/' }); },
  });
  assert.equal(requests, 1);
  assert.equal(result.error.code, 'NON_PUBLIC_URL');
  assert.match(result.error.message, /公网地址/u);
});

test('系统 DNS 仅返回代理占位地址时通过公网重新解析，仍校验最终 IP', async () => {
  const placeholders = async () => [{ address: '198.18.0.8', family: 4 }, { address: '2001:2::2', family: 6 }];
  const requestPage = async (_, addresses) => {
    assert.deepEqual(addresses, [publicIp]);
    return response(200, { 'content-type': 'text/plain' }, '公告');
  };
  const ok = await readPublicUrl({ url }, { resolve: placeholders, publicResolve: resolve, requestPage });
  assert.equal(ok.data.text, '公告');
  const refusal = await readPublicUrl({ url }, { resolve: placeholders, publicResolve: async () => [{ address: '::1', family: 6 }], requestPage });
  assert.match(refusal.error.message, /公网地址/u);
});

test('超长正文截短并标注；未授权、二进制或超过体积上限均返回错误', async () => {
  const run = page => readPublicUrl({ url }, { resolve, requestPage: async () => page });
  assert.equal((await run(response(200, { 'content-type': 'text/plain' }, 'x'.repeat(16000)))).data.truncated, true);
  assert.match((await run(response(403, {}))).error.message, /403/u);
  assert.match((await run(response(200, { 'content-type': 'application/pdf' }))).error.message, /HTML/u);
  assert.match((await run(response(200, { 'content-type': 'text/plain' }, Buffer.alloc(2 * 1024 * 1024 + 1)))).error.message, /大小/u);
});

test('未完成的 DNS 解析可取消，不再请求网页', async () => {
  const controller = new AbortController();
  let requests = 0;
  const result = readPublicUrl({ url }, { signal: controller.signal, resolve: () => new Promise(() => {}), requestPage: () => requests++ });
  controller.abort();
  assert.deepEqual(await result, {
    tool: 'read_url', ok: false, data: null,
    error: { code: 'CANCELLED', message: '网页读取已取消。' },
  });
  assert.equal(requests, 0);
});

test('网页读取超过既有时限时返回 TIMEOUT', async t => {
  const timeout = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => timeout.signal);
  let requests = 0;
  const result = readPublicUrl({ url }, { resolve: () => new Promise(() => {}), requestPage: () => requests++ });
  timeout.abort(new DOMException('Timed out', 'TimeoutError'));
  assert.deepEqual(await result, {
    tool: 'read_url', ok: false, data: null,
    error: { code: 'TIMEOUT', message: '网页读取已超时。' },
  });
  assert.equal(requests, 0);
});
