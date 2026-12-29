import { spawnSync } from 'node:child_process';
import { hash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import { fixture } from './fixture.mjs';
import { evaluate } from './score.mjs';
import { report } from './report.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const rag = 'backend/eval/rag/';
const kb = 'backend/knowledge/src/myproject_kb/';
const sources = [
  ...['run.mjs', 'retrieve.py', 'fixture.mjs', 'score.mjs', 'report.mjs'].map(file => rag + file),
  'backend/tests/disposable_postgres.py', 'backend/knowledge-runtime.mjs', 'backend/knowledge/uv.lock',
  ...['api', 'ask_routes', 'search', 'passages', 'vector_v1', 'documents', 'workflow', 'parsing', 'markdown',
    'policy_text', 'library_routes', 'db', 'folders', 'embedding', 'model_settings', 'http_contract'].map(file => kb + file + '.py'),
];

export function hashes(data, extra = []) {
  const files = Object.fromEntries([...sources, ...extra].map(path => [path, hash('sha256', readFileSync(join(root, path)))]));
  return { ...data.hashes, ...files };
}

function adapterFailure(data, result, status) {
  const violations = [];
  const locations = new Set(['database', 'startup', 'cleanup']);
  for (const { key, source } of data.passages) locations.add(key.split('.')[0] + '.' + source);
  for (const item of data.cases) {
    for (const id of item.probe ? [item.id, item.id + '.probe'] : [item.id]) {
      locations.add(id);
      const observed = result?.observed?.[id];
      if (!Array.isArray(observed)) continue;
      const forbiddenHits = item.forbidden.filter(key => observed.includes(key));
      if (forbiddenHits.length) violations.push({ id, forbiddenHits });
    }
  }
  const { item, completed, error } = result ?? {};
  const safe = locations.has(item) && Number.isInteger(completed) && completed >= 0 && completed <= data.cases.length &&
    typeof error === 'string' && /^(?:(?:ranked|upload) HTTP \d{3}|[A-Za-z]+(?:Error|Exception)|[a-z ]{1,60}(?: \d+)?)$/.test(error);
  const message = safe ? '失败位置、已完成题数及原因 ' + [item, completed, error].join(' ') : '适配器异常退出 ' + status;
  return Object.assign(Error(message), { violations });
}

export function adapter(data, spawn = spawnSync) {
  const questions = data.cases.map(({ id, question, probe }) => ({ id, question, probe }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(path|pathext|systemroot|windir|comspec|home|userprofile|localappdata|appdata|temp|tmp|tmpdir|xdg_runtime_dir)$/i.test(key)));
  const windows = process.platform === 'win32';
  const python = windows ? 'python' : join(root, 'backend/knowledge/.venv/bin/python');
  const child = spawn(python, ['-I', '-B', join(root, rag, 'retrieve.py')], {
    input: JSON.stringify({ passages: data.passages, questions }), cwd: root, encoding: 'utf8', windowsHide: true, env,
  });
  if (child.error) throw Error('Python 启动失败 ' + child.error.code);
  let result;
  try {
    result = JSON.parse(child.stdout);
  } catch {
    throw Error('适配器未返回有效记录，请检查知识库 Python 依赖。退出码 ' + child.status);
  }
  if (child.status !== 0) throw adapterFailure(data, result, child.status);
  return result;
}

export function checkSettings(settings) {
  const known = ['route', 'scope', 'limit', 'rrfOffset', 'workspace', 'role', 'principal', 'embedding', 'fusion', 'fusionWeights', 'python'];
  const weights = settings?.fusionWeights;
  if (!weights || Object.keys(weights).length !== 2 || !['lexical', 'sparse'].every(key =>
    Object.hasOwn(weights, key) && Number.isFinite(weights[key]) && weights[key] > 0)) throw Error('融合权重设置异常');
  if (settings?.route !== '/v1/evidence/ranked' || settings.limit !== 10 || settings.role !== 'reader' ||
      settings.workspace !== 'robot-chat' || settings.principal !== 'robot-reader' || settings.embedding !== false ||
      settings.scope !== 'original' || !Number.isInteger(settings.rrfOffset) || settings.rrfOffset < 0 ||
      settings.fusion !== 'lexical + sparse RRF' || Object.keys(settings).some(key => !known.includes(key)) ||
      (Object.hasOwn(settings, 'python') && (typeof settings.python !== 'string' || !/^\d+\.\d+\.\d+$/.test(settings.python)))) {
    throw Error('检索设置异常');
  }
}

export function measure(split, lookup = adapter) {
  const meta = { startedAt: new Date().toISOString(), node: process.version, split };
  try {
    const data = fixture(split);
    meta.version = data.version;
    meta.hashes = hashes(data);
    const response = lookup(data);
    const { settings, rankings } = response;
    checkSettings(settings);
    if (Object.keys(response).length !== 2 || !Array.isArray(rankings) || rankings.some(row => Object.keys(row ?? {}).length !== 2)) {
      throw Error('初查响应含意外字段或缺少排名');
    }
    meta.settings = settings;
    if (!isDeepStrictEqual(meta.hashes, hashes(fixture(split)))) throw Error('运行过程中数据或代码发生变化');
    return { ...meta, ...evaluate(data, rankings) };
  } catch (error) {
    const violations = error.violations ?? [];
    return { ...meta, valid: false, failures: [...violations, { error: error.message }],
      forbiddenHits: violations.flatMap(item => item.forbiddenHits).length };
  }
}

export function replay(saved) {
  const data = fixture(saved.split);
  if (saved.valid !== true || saved.version !== data.version || saved.hashes?.corpus !== data.hashes.corpus ||
      saved.hashes?.questions !== data.hashes.questions) throw Error('无效记录或数据版本不匹配');
  for (const path of sources) {
    const digest = saved.hashes[path];
    if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/i.test(digest)) throw Error('缺少有效的实现哈希 ' + path);
  }
  checkSettings(saved.settings);
  const result = evaluate(data, saved.rows);
  if (!result.valid) throw Error('重算发现禁止片段');
  return result;
}

function main(args) {
  if (args.length === 2 && args[0] === '--rescore') {
    const result = replay(JSON.parse(readFileSync(args[1], 'utf8')));
    console.log(JSON.stringify({ split: result.split, overall: result.overall, byCategory: result.byCategory }, null, 2));
    return;
  }
  if (!['--retrieval', '--retrieval --held-out'].includes(args.join(' ')) || args.some(arg => /\s/.test(arg))) {
    throw Error('用法为 --retrieval [--held-out] 或 --rescore results.json');
  }
  const split = args.length === 2 ? 'held-out' : 'development';
  const tmp = join(root, 'tmp');
  mkdirSync(tmp, { recursive: true });
  const folder = mkdtempSync(join(tmp, 'rag-v1-' + split + '-'));
  console.log(folder);
  const result = measure(split);
  writeFileSync(join(folder, 'report.md'), report(result), { flag: 'wx' });
  writeFileSync(join(folder, 'results.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify(result.valid ? result.overall : result.failures, null, 2));
  if (!result.valid) process.exitCode = 2;
}

if (import.meta.main) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
