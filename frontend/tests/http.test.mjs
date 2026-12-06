import test from 'node:test';
import assert from 'node:assert/strict';
import {
  defaultHttpMessage, httpErrorFromData, NETWORK_ERROR_MESSAGE, requestJson,
} from '../src/http.js';
import { api } from '../src/ui.js';
import { deleteDocument, loadLibrary } from '../src/knowledge-api.js';

function stubFetch(t, handler) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  t.after(() => { globalThis.fetch = original; });
}

const json = (value, status = 200) => new Response(JSON.stringify(value), {
  status,
  headers: { 'Content-Type': 'application/json' },
});

test('httpErrorFromData 区分状态码、支持 detail 回退并仅在 422 保留结构化字段', () => {
  assert.equal(defaultHttpMessage(401), '登录已失效，请重新登录管理员账号');
  assert.equal(defaultHttpMessage(403), '当前会话无权执行此操作');
  assert.equal(defaultHttpMessage(422), '输入参数校验未通过，请检查填写内容');
  assert.equal(defaultHttpMessage(502), '后台或上游服务暂不可用，请稍后重试');
  assert.equal(defaultHttpMessage(500), '请求失败（HTTP 500）');

  const e422 = httpErrorFromData(422, {
    detail: 'Python 校验错误', field: 'apiKey', candidateIndex: 0, candidateId: 'c1', extra: true,
  }, { acceptDetail: true });
  assert.equal(e422.status, 422);
  assert.equal(e422.message, 'Python 校验错误');
  assert.equal(e422.field, 'apiKey');
  assert.equal(e422.candidateIndex, 0);
  assert.equal(e422.candidateId, 'c1');
  assert.equal(e422.extra, undefined);

  // Without acceptDetail, detail is ignored and default Chinese message is used
  const noDetail = httpErrorFromData(403, { detail: 'raw detail' });
  assert.equal(noDetail.status, 403);
  assert.equal(noDetail.message, '当前会话无权执行此操作');

  // Non-422 does not retain 422 structured fields
  const e502 = httpErrorFromData(502, { message: '上游故障', field: 'base', candidateIndex: 0, candidateId: 'c1' });
  assert.equal(e502.field, undefined);
  assert.equal(e502.candidateIndex, undefined);
  assert.equal(e502.candidateId, undefined);
});

test('requestJson 支持 204 空响应并统一处理网络异常与非 JSON 响应', async t => {
  stubFetch(t, async () => new Response(null, { status: 204 }));
  assert.equal(await requestJson('/api/test', {}, { allowNoContent: true }), null);
  assert.equal(await deleteDocument('a'.repeat(32)), null);

  stubFetch(t, async () => { throw new TypeError('Failed to fetch'); });
  await assert.rejects(() => requestJson('/api/test'), err =>
    err.status === undefined && err.kind === 'network' && err.message === NETWORK_ERROR_MESSAGE);

  stubFetch(t, async () => new Response('<html>502 Bad Gateway</html>', { status: 502 }));
  await assert.rejects(() => requestJson('/api/test'), err =>
    err.status === 502 && err.kind === 'invalid_response'
    && err.message === '服务返回异常响应（HTTP 502），请检查后台或代理状态后重试');

  stubFetch(t, async () => new Response('not-json', { status: 200 }));
  await assert.rejects(() => requestJson('/api/test'), err =>
    err.status === undefined && err.kind === 'invalid_response' && err.message.includes('无法解析'));
});

test('knowledge-api 与 ui.api 在网络失败、非 JSON 502 及 401/403 上保持一致且可区分的中文错误', async t => {
  stubFetch(t, async () => { throw new TypeError('Failed to fetch'); });
  let uiNet, kbNet;
  try { await api('model'); } catch (e) { uiNet = e; }
  try { await loadLibrary(); } catch (e) { kbNet = e; }
  assert.equal(kbNet.message, uiNet.message);
  assert.equal(kbNet.message, NETWORK_ERROR_MESSAGE);
  assert.equal(kbNet.kind, 'network');

  stubFetch(t, async () => new Response('<html>502 Bad Gateway</html>', { status: 502 }));
  let ui502, kb502;
  try { await api('model'); } catch (e) { ui502 = e; }
  try { await loadLibrary(); } catch (e) { kb502 = e; }
  assert.equal(kb502.status, 502);
  assert.equal(kb502.message, ui502.message);
  assert.equal(kb502.message, '服务返回异常响应（HTTP 502），请检查后台或代理状态后重试');

  stubFetch(t, async () => json({ detail: '知识库只读' }, 403));
  await assert.rejects(() => loadLibrary(), err => err.status === 403 && err.message === '知识库只读');

  stubFetch(t, async () => json({}, 401));
  await assert.rejects(() => loadLibrary(), err => err.status === 401 && err.message === '登录已失效，请重新登录管理员账号');
});
