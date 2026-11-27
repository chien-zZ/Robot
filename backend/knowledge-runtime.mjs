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

function invoke(python, database, token, request, body, signal) {
  signal.throwIfAborted();
  return new Promise((fulfill, reject) => {
    const child = spawn(python, ['-m', 'myproject_kb.internal_request', database], {
      env: { ...process.env, MYPROJECT_KB_SERVICE_TOKEN: token },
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

export function knowledgeRuntime({ database, python = knowledgePython, serviceToken = process.env.MYPROJECT_KB_SERVICE_TOKEN }) {
  const adminToken = /^[!-~]{24,256}$/.test(serviceToken ?? '') ? 'Bearer ' + serviceToken : '';
  const token = adminToken ? serviceToken : randomBytes(32).toString('hex');
  let searches = 0;
  let management = 0;
  return {
    async evidence(question, signal, trace) {
      if (searches >= 4) throw Error('Knowledge retrieval is busy');
      searches++;
      try {
        const response = await invoke(python, database, token, {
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
          if (length > maxRequest) throw fail(413, '知识库请求过大');
          chunks.push(chunk);
        }
        const headers = Object.fromEntries(callerHeaders.flatMap(name =>
          req.headersDistinct[name]?.length === 1 ? [[name, req.headers[name]]] : []));
        const { status, headers: resultHeaders, body } = await invoke(python, database, token, {
          method: req.method, path: url.pathname + url.search, headers: { ...headers, authorization: adminToken },
        }, Buffer.concat(chunks), AbortSignal.any([connection.signal, AbortSignal.timeout(120000)]))
          .catch(() => { throw fail(503, '知识库暂时不可用，请稍后重试'); });
        for (const name of responseHeaders) if (resultHeaders[name]) res.setHeader(name, resultHeaders[name]);
        res.writeHead(status).end(body);
      } finally {
        res.off('close', disconnect);
        management--;
      }
    },
  };
}
