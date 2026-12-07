import { accountFixture, adminLogin } from './account-fixtures.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { consoleServer } from '../console-api.mjs';

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return 'http://127.0.0.1:' + server.address().port;
}

test('管理台知识库路由校验登录态、同源与路径白名单，并透传二进制和查询参数', async t => {
  const forwarded = [];
  const knowledge = {
    async admin(req, res, targetPath) {
      const body = Buffer.concat(await Array.fromAsync(req));
      forwarded.push({ method: req.method, targetPath, contentType: req.headers['content-type'], body: body.toString('utf8') });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, targetPath }));
    },
  };
  const origin = await listen(t, consoleServer({ auth: accountFixture().auth, knowledge }));

  assert.equal((await fetch(origin + '/api/knowledge/library')).status, 401);

  const login = await fetch(origin + '/api/login', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify(adminLogin),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('Set-Cookie').split(';')[0];

  const badOrigin = await fetch(origin + '/api/knowledge/folders', {
    method: 'POST',
    headers: { Cookie: cookie, Origin: 'http://evil.invalid', 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: '制度' }),
  });
  assert.equal(badOrigin.status, 403);

  const forbidden = await fetch(origin + '/api/knowledge/admin/models/chat', { headers: { Cookie: cookie } });
  assert.equal(forbidden.status, 404);

  const badId = await fetch(origin + '/api/knowledge/folders/not-valid-id', {
    method: 'DELETE',
    headers: { Cookie: cookie, Origin: origin },
  });
  assert.equal(badId.status, 404);

  const folderId = 'a'.repeat(32);
  const lib = await fetch(`${origin}/api/knowledge/library?folder_id=${folderId}`, { headers: { Cookie: cookie } });
  assert.equal(lib.status, 200);
  assert.equal((await lib.json()).targetPath, `/v1/library?folder_id=${folderId}`);

  const upload = await fetch(`${origin}/api/knowledge/documents?filename=a.md&visibility=workspace&folder_id=${folderId}`, {
    method: 'POST',
    headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/octet-stream' },
    body: '# 标题\n\n正文',
  });
  assert.equal(upload.status, 200);

  const rename = await fetch(`${origin}/api/knowledge/folders/${folderId}`, {
    method: 'PATCH',
    headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: '新目录' }),
  });
  assert.equal(rename.status, 200);

  const preview = await fetch(`${origin}/api/knowledge/folders/${folderId}/delete-preview`, {
    headers: { Cookie: cookie },
  });
  assert.equal(preview.status, 200);

  const del = await fetch(`${origin}/api/knowledge/folders/${folderId}`, {
    method: 'DELETE',
    headers: { Cookie: cookie, Origin: origin },
  });
  assert.equal(del.status, 200);

  const payload = JSON.stringify({ visibility: 'workspace', items: [] });
  const preflight = await fetch(`${origin}/api/knowledge/documents/preflight`, {
    method: 'POST', headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' }, body: payload,
  });
  assert.equal(preflight.status, 200);
  assert.deepEqual(forwarded.at(-1), { method: 'POST', targetPath: '/v1/documents/preflight', contentType: 'application/json', body: payload });
  assert.equal(forwarded.length, 6);
  assert.equal(forwarded[1].body, '# 标题\n\n正文');
  assert.equal(forwarded[1].contentType, 'application/octet-stream');
  assert.equal(forwarded[2].method, 'PATCH');
  assert.equal(forwarded[3].targetPath, `/v1/folders/${folderId}/delete-preview`);
  assert.equal(forwarded[4].method, 'DELETE');
});
