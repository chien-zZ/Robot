import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { problem } from './http-errors.mjs';
import { knowledgeWorkers } from './knowledge-workers.mjs';
import { toolFailure } from './tool-result.mjs';
import { travelDemoEnabled, travelDemoUnavailable } from './travel-demo.mjs';

const project = fileURLToPath(new URL('./knowledge/', import.meta.url));
export const knowledgePython = resolve(project, process.platform === 'win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python');
const maxRequest = 4 * 1024 * 1024;
const searchLimit = 4;
export const travelStepTimeoutMs = 12000;
const managementLimit = 2;
const callerHeaders = ['content-type', 'x-kb-workspace', 'x-kb-principal', 'x-kb-role'];
export const reader = Object.freeze({ 'x-kb-workspace': 'robot-chat', 'x-kb-principal': 'robot-reader', 'x-kb-role': 'reader' });
export const interviewReader = account => ({ ...reader, 'x-kb-workspace': 'interview-demo', 'x-kb-principal': account });
const responseHeaders = ['content-type', 'content-disposition', 'www-authenticate', 'x-kb-trace-cleanup'];
const adminErrors = new Map([
  ['Folder not found', '文件夹不存在或已被删除'],
  ['Document not found', '文档不存在或已被删除'],
  ['Document or chunk not found', '文档或片段不存在'],
  ['Folder name already exists in this location', '同级目录下已存在同名文件夹'],
  ['Same content already exists in another folder', '相同内容的文档已存在于其他文件夹中'],
  ['Same content already exists', '知识库中已存在相同内容的文档'],
  ['Request body too large', '文件超过大小限制（Markdown 最大 4 MB，其他格式最大 2 MB）'],
  ['Unsupported document type', '暂不支持该文件格式，请上传 .md、.txt、.docx 或 .pdf 文件'],
  ['Invalid name', '名称格式无效，不能包含 / \\ : 等特殊字符'],
  ['Invalid filename', '文件名格式无效'],
  ['Empty document', '文件内容不能为空'],
  ['Invalid folder', '文件夹参数无效'],
  ['Invalid document metadata', '文档信息无效'],
  ['Folder contains documents owned by another user', '该文件夹包含其他归属者的文档，无法删除'],
  ['Writer role required', '需要知识库写入权限'],
  ['Invalid library selection request', '所选项目参数无效'],
  ['Library selection request is too large', '所选项目过多，无法一次提交'],
  ['Library selection has changed', '部分所选项目已移动或不存在，请刷新后重试'],
  ['Library selection contains documents you cannot manage', '所选项目中含有无权管理的文档'],
  ['Library destination contains a conflicting name', '目标目录中存在同名项目'],
  ['Cannot move a folder into itself or a descendant', '不能将文件夹移到自身或其子目录'],
  ['Library delete preview has changed', '待删除内容已变化，请重新预览并确认'],
  ['Embedding service unavailable', '向量模型服务暂不可用，请检查模型配置'],
  ['Knowledge base unavailable', '知识库暂不可用，请确认已初始化知识库数据库'],
]);

function translateError(body) {
  try {
    const detail = JSON.parse(body.toString('utf8')).detail;
    if (typeof detail === 'string') return adminErrors.get(detail) ?? detail;
  } catch { /* Non-JSON error body falls back to generic message. */ }
  return '知识库操作失败，请稍后重试';
}

function serviceClaims(req, res, token) {
  const fail = (status, message) => Object.assign(Error(message), { status });
  if (!token) throw fail(404, '未找到接口');
  const authorization = Buffer.from(req.headers.authorization ?? '');
  const expected = Buffer.from(token);
  if (req.headersDistinct.authorization?.length !== 1 || authorization.length !== expected.length ||
    !timingSafeEqual(authorization, expected)) {
    res.setHeader('WWW-Authenticate', 'Bearer');
    throw fail(401, '需要知识库服务凭据');
  }
  return Object.fromEntries(callerHeaders.flatMap(name => req.headersDistinct[name]?.length === 1 ? [[name, req.headers[name]]] : []));
}

export class KnowledgeSourceChanged extends Error {
  constructor(status) {
    super('知识库资料已变化或无法读取。');
    this.status = status;
  }
}

export function knowledgeRuntime({
  connection, pool, traceCapacity, python = knowledgePython, serviceToken = process.env.MYPROJECT_KB_SERVICE_TOKEN,
  travelDemo = travelDemoEnabled(),
  launch = (executable, options) => spawn(executable, ['-m', 'myproject_kb.internal_request'], options),
}) {
  const adminToken = /^[!-~]{24,256}$/.test(serviceToken ?? '') ? 'Bearer ' + serviceToken : '';
  const token = adminToken ? serviceToken : randomBytes(32).toString('hex');
  const writerHeaders = {
    authorization: 'Bearer ' + token,
    'x-kb-workspace': 'robot-chat',
    'x-kb-principal': 'robot-admin',
    'x-kb-role': 'writer',
  };
  const environment = { ...process.env, MYPROJECT_KB_SERVICE_TOKEN: token,
    MYPROJECT_KB_DATABASE_OPTIONS: JSON.stringify(connection),
    ROBOT_TRAVEL_DEMO: travelDemo ? '1' : '0',
    ...(traceCapacity !== undefined && { MYPROJECT_KB_TRACE_CAPACITY: String(traceCapacity) }) };
  delete environment.ROBOT_TRAVEL_SIGNING_KEY;
  if (travelDemo && pool) environment.ROBOT_TRAVEL_SIGNING_KEY = randomBytes(32).toString('hex');
  const startOptions = {
    env: environment, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
  };
  const workers = knowledgeWorkers(() => launch(python, startOptions), searchLimit + managementLimit);
  let searches = 0;
  let management = 0;
  async function readEvidence(path, payload, signal, trace, claims) {
    if (searches >= searchLimit) throw Error('Knowledge retrieval is busy');
    searches++;
    try {
      const response = await workers.invoke({
        method: 'POST', path, headers: {
          authorization: 'Bearer ' + token, 'content-type': 'application/json',
          ...claims,
          ...(trace && { 'x-robot-trace-id': trace }),
        },
      }, JSON.stringify(payload), AbortSignal.any([signal, AbortSignal.timeout(12000)]));
      signal.throwIfAborted();
      if (response.status === 401 || response.status === 403) throw problem(response.status, '当前没有知识库读取权限。');
      if (response.status === 404 || response.status === 409) throw new KnowledgeSourceChanged(response.status);
      if (response.status !== 200) throw Error(`Knowledge request failed HTTP ${response.status}`);
      try { return JSON.parse(response.body); }
      catch { throw Error('Invalid knowledge evidence response'); }
    } finally { searches--; }
  }
  async function forward(req, res, targetPath, headers, translateErrors, viewer) {
    const fail = (status, message) => Object.assign(Error(message), { status });
    if (management >= managementLimit) throw fail(503, '知识库正在处理其他请求，请稍后重试');
    management++;
    const connection = new AbortController();
    const disconnect = () => connection.abort();
    res.once('close', disconnect);
    if (res.destroyed) disconnect();
    const unobserve = viewer?.temporary ? viewer.observe(disconnect) : undefined;
    try {
      const chunks = [];
      let length = 0;
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        length += chunk.length;
        if (length > maxRequest) {
          const message = targetPath.startsWith('/v1/library/batch/')
            ? adminErrors.get('Library selection request is too large')
            : '文件超过大小限制（最大 4 MB）';
          throw fail(413, message);
        }
        chunks.push(chunk);
      }
      const { status, headers: resultHeaders, body } = await workers.invoke({
        method: req.method, path: targetPath, headers,
      }, Buffer.concat(chunks), AbortSignal.any([connection.signal, AbortSignal.timeout(120000)]))
        .catch(() => {
          viewer?.assertLive();
          throw fail(503, '知识库暂时不可用，请稍后重试');
        });
      viewer?.assertLive();
      if (translateErrors && status >= 400) throw fail(status, translateError(body));
      for (const name of responseHeaders) if (resultHeaders[name]) res.setHeader(name, resultHeaders[name]);
      res.writeHead(status).end(body);
    } finally {
      unobserve?.();
      res.off('close', disconnect);
      management--;
    }
  }
  const travel = travelDemo && pool ? {
    async canDraftTravel(accountId) {
      const { canDraftTravel } = await import('./travel-bindings.mjs');
      return canDraftTravel(pool, accountId);
    },
    async travelStep(accountId, requestId, { signal, ...body }) {
      const failure = message => toolFailure(body.tool, 'WRITE_NOT_APPLIED', message);
      if (searches >= searchLimit) return failure('知识库正在处理其他请求。');
      searches++;
      try {
        const deadline = AbortSignal.timeout(travelStepTimeoutMs);
        const response = await workers.invoke({ travel: true, account_id: accountId, request_id: requestId },
          JSON.stringify(body), signal ? AbortSignal.any([signal, deadline]) : deadline);
        return JSON.parse(response.body);
      } finally {
        searches--;
      }
    },
  } : {};
  const evidenceClient = claims => ({
    evidence(question, scopeQuestion, signal, trace) {
      return readEvidence('/v1/evidence/ranked', { question, scope_question: scopeQuestion }, signal, trace, claims);
    },
    async validateEvidence(references, question, signal, trace) {
      const data = await readEvidence('/v1/evidence/validate', { references, scope_question: question }, signal, trace, claims);
      if (typeof data?.valid !== 'boolean') throw Error('Invalid knowledge validation response');
      return data.valid;
    },
  });
  return {
    travelDemo,
    ...travel,
    prewarm: workers.prewarm,
    close: workers.close,
    kill: workers.kill,
    ...evidenceClient(reader),
    interview: account => evidenceClient(interviewReader(account)),
    citation(req, res, path, viewer, interviewAccount) {
      const claims = interviewAccount ? interviewReader(interviewAccount) : reader;
      return forward(req, res, path, { ...claims, authorization: 'Bearer ' + token }, true, viewer);
    },
    async manage(req, res, url) {
      if (!travelDemo && /^\/v1\/travel-ticket(?:\/|$)/u.test(url.pathname)) throw travelDemoUnavailable();
      const headers = serviceClaims(req, res, adminToken);
      return forward(req, res, url.pathname + url.search, { ...headers, authorization: adminToken }, false);
    },
    async embeddingMetadata(signal) {
      if (management >= managementLimit) throw problem(429, '知识库正在处理其他请求，请稍后重试');
      management++;
      try {
        const deadline = AbortSignal.timeout(12000);
        const response = await workers.invoke({
          method: 'GET', path: '/v1/admin/models/embedding', headers: writerHeaders,
        }, '', signal ? AbortSignal.any([signal, deadline]) : deadline);
        if (response.status === 401 || response.status === 403) throw problem(403, '当前没有向量模型读取权限。');
        if (response.status === 429) throw problem(429, '向量模型配置读取过于频繁，请稍后重试');
        if (response.status !== 200) throw problem(503, '向量模型配置暂时不可用，请稍后重试');
        const { model, enabled } = JSON.parse(response.body);
        return { model, enabled };
      } finally {
        management--;
      }
    },
    admin(req, res, targetPath) {
      const contentType = req.headersDistinct['content-type']?.length === 1 ? { 'content-type': req.headers['content-type'] } : {};
      return forward(req, res, targetPath, { ...contentType, ...writerHeaders }, true);
    },
  };
}
