import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('./knowledge/', import.meta.url));
export const knowledgePython = resolve(project, process.platform === 'win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python');
const maxRequest = 4 * 1024 * 1024;
const maxResponse = 32 * 1024 * 1024;
const callerHeaders = ['content-type', 'x-kb-workspace', 'x-kb-principal', 'x-kb-role'];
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

function invoke(python, environment, request, body, signal) {
  signal.throwIfAborted();
  return new Promise((fulfill, reject) => {
    const child = spawn(python, ['-m', 'myproject_kb.internal_request'], {
      env: environment,
      stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, signal,
    });
    const chunks = [];
    let length = 0;
    child.once('error', reject);
    child.stdin.on('error', () => {}); // A startup failure is reported by the child exit handler.
    child.stdout.on('data', chunk => {
      length += chunk.length;
      if (length > maxResponse) child.kill();
      else chunks.push(chunk);
    });
    child.once('close', code => {
      try {
        if (code !== 0 || length > maxResponse) throw Error('Knowledge request process failed');
        const data = Buffer.concat(chunks);
        const end = data.indexOf(10);
        if (end < 0) throw Error('Missing knowledge response header');
        fulfill({ ...JSON.parse(data.subarray(0, end)), body: data.subarray(end + 1) });
      } catch (error) { reject(error); }
    });
    child.stdin.write(JSON.stringify(request) + '\n');
    child.stdin.end(body);
  });
}

export function knowledgeRuntime({ connection, traceCapacity, python = knowledgePython, serviceToken = process.env.MYPROJECT_KB_SERVICE_TOKEN }) {
  const adminToken = /^[!-~]{24,256}$/.test(serviceToken ?? '') ? 'Bearer ' + serviceToken : '';
  const token = adminToken ? serviceToken : randomBytes(32).toString('hex');
  const environment = { ...process.env, MYPROJECT_KB_SERVICE_TOKEN: token,
    MYPROJECT_KB_DATABASE_OPTIONS: JSON.stringify(connection),
    ...(traceCapacity !== undefined && { MYPROJECT_KB_TRACE_CAPACITY: String(traceCapacity) }) };
  let searches = 0;
  let management = 0;
  async function forward(req, res, targetPath, headers, translateErrors) {
    const fail = (status, message) => Object.assign(Error(message), { status });
    if (management >= 2) throw fail(503, '知识库正在处理其他请求，请稍后重试');
    management++;
    const connection = new AbortController();
    const disconnect = () => connection.abort();
    res.once('close', disconnect);
    try {
      const chunks = [];
      let length = 0;
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        length += chunk.length;
        if (length > maxRequest) throw fail(413, '文件超过大小限制（最大 4 MB）');
        chunks.push(chunk);
      }
      const { status, headers: resultHeaders, body } = await invoke(python, environment, {
        method: req.method, path: targetPath, headers,
      }, Buffer.concat(chunks), AbortSignal.any([connection.signal, AbortSignal.timeout(120000)]))
        .catch(() => { throw fail(503, '知识库暂时不可用，请稍后重试'); });
      if (translateErrors && status >= 400) throw fail(status, translateError(body));
      for (const name of responseHeaders) if (resultHeaders[name]) res.setHeader(name, resultHeaders[name]);
      res.writeHead(status).end(body);
    } finally {
      res.off('close', disconnect);
      management--;
    }
  }
  return {
    async evidence(question, signal, trace) {
      if (searches >= 4) throw Error('Knowledge retrieval is busy');
      searches++;
      try {
        const response = await invoke(python, environment, {
          method: 'POST', path: '/v1/evidence', headers: {
            authorization: 'Bearer ' + token, 'content-type': 'application/json',
            'x-kb-workspace': 'robot-chat', 'x-kb-principal': 'robot-reader', 'x-kb-role': 'reader',
            ...(trace && { 'x-robot-trace-id': trace }),
          },
        }, JSON.stringify({ question }), AbortSignal.any([signal, AbortSignal.timeout(12000)]));
        return { status: response.status, citations: response.status === 200 ? JSON.parse(response.body).citations : undefined };
      } finally { searches--; }
    },
    async manage(req, res, url) {
      const fail = (status, message) => Object.assign(Error(message), { status });
      if (!adminToken) throw fail(404, '未找到接口');
      const authorization = Buffer.from(req.headers.authorization ?? '');
      const expected = Buffer.from(adminToken);
      if (req.headersDistinct.authorization?.length !== 1 || authorization.length !== expected.length ||
        !timingSafeEqual(authorization, expected)) {
        res.setHeader('WWW-Authenticate', 'Bearer');
        throw fail(401, '需要知识库服务凭据');
      }
      const headers = Object.fromEntries(callerHeaders.flatMap(name =>
        req.headersDistinct[name]?.length === 1 ? [[name, req.headers[name]]] : []));
      return forward(req, res, url.pathname + url.search, { ...headers, authorization: adminToken }, false);
    },
    admin(req, res, targetPath) {
      const contentType = req.headersDistinct['content-type']?.length === 1 ? { 'content-type': req.headers['content-type'] } : {};
      return forward(req, res, targetPath, {
        ...contentType,
        authorization: 'Bearer ' + token,
        'x-kb-workspace': 'robot-chat',
        'x-kb-principal': 'robot-admin',
        'x-kb-role': 'writer',
      }, true);
    },
  };
}
