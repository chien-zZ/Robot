import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { run } from 'node:test';
import { inspect } from 'node:util';
import { memoryResult } from './scenarios-v1.mjs';

const missing = { status: 'pending', reason: 'missing' };
const unavailable = { status: 'error', reason: 'runner' };

export async function nodeResults(root, cases, saveLog) {
  const found = {};
  const log = [];
  const files = Object.groupBy(cases, item => item.provenance.file);
  for (const [file, items] of Object.entries(files)) {
    const path = resolve(root, file);
    if (!existsSync(path)) continue;
    const byName = new Map(items.map(item => [item.provenance.selector, item.id]));
    const patterns = [...byName.keys()].map(name => new RegExp(`^${RegExp.escape(name)}$`, 'u'));
    const guard = 'data:text/javascript,globalThis.fetch=()=>{throw Error("Offline evaluation")};';
    let fileFailed = false;
    for await (const { type, data } of run({
      files: [path], testNamePatterns: patterns, execArgv: ['--import', guard], timeout: 30_000,
    })) {
      if (!['test:pass', 'test:fail', 'test:stdout', 'test:stderr'].includes(type)) continue;
      log.push(`${type} ${inspect(data, { depth: 5, colors: false })}`);
      const id = byName.get(data.name);
      if (!id && type === 'test:fail') fileFailed = true;
      if (!id || data.file !== path || data.nesting !== 0) continue;
      if (data.skip || data.todo) found[id] = { status: 'pending', reason: 'skipped' };
      else if (type === 'test:pass') found[id] = { status: 'pass' };
      else if (type === 'test:fail') {
        found[id] = { status: data.details.error?.cause?.code === 'ERR_ASSERTION' ? 'fail' : 'error' };
      }
    }
    if (fileFailed) {
      for (const { id } of items) {
        if (found[id]?.status !== 'fail') found[id] = unavailable;
      }
    }
  }
  saveLog(log.join('\n') + '\n');
  return found;
}

function pytestResults(root, directory, cases, pythonOverride) {
  if (!cases.length) return {};
  const windows = process.platform === 'win32';
  const knowledge = join(root, 'backend/knowledge');
  const python = pythonOverride ?? (windows ? join(root, '.venv/Scripts/python.exe') : join(knowledge, '.venv/bin/python'));
  const output = join(directory, 'pytest-results.json');
  const key = ({ provenance: { file, selector } }) => `${file.slice('backend/knowledge/'.length)}::${selector}`;
  const command = [python, '-B', join(root, 'backend/eval/pytest-checks.py'), output, ...cases.map(key)];
  const excluded = /^(PG|PYTEST_|MYPROJECT_KB_|ECHO_TEST_POSTGRES$|LANGSMITH_|LANGCHAIN_)/i;
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !excluded.test(name)));
  if (windows && !pythonOverride) {
    // Use the root environment's Docker access with the knowledge project's dependencies.
    const paths = [join(knowledge, 'src'), join(knowledge, '.venv/Lib/site-packages')].filter(existsSync);
    if (paths.length) env.PYTHONPATH = [process.env.PYTHONPATH, ...paths].filter(Boolean).join(delimiter);
  }
  delete env.DOCKER_CONTEXT;
  env.DOCKER_HOST = windows ? 'npipe:////./pipe/docker_engine' : 'unix:///var/run/docker.sock';
  env.PYTHONUTF8 = '1';
  env.PYTEST_DISABLE_PLUGIN_AUTOLOAD = '1';
  const result = spawnSync(command[0], command.slice(1), {
    cwd: knowledge, env, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, windowsHide: true,
  });
  writeFileSync(join(directory, 'pytest.log'), [
    JSON.stringify(command), `exit=${result.status} signal=${result.signal}`, result.error?.message, result.stdout, result.stderr,
  ].join('\n'));
  const outputExists = existsSync(output);
  const found = outputExists ? JSON.parse(readFileSync(output, 'utf8')) : {};
  const completed = outputExists && [0, 1, 5].includes(result.status);
  return Object.fromEntries(cases.map(item => [item.id, found[key(item)] ?? (completed ? missing : unavailable)]));
}

export function resolveOutcome(item, found) {
  const { adapter } = item.provenance;
  if (adapter === 'memory-context') return memoryResult(item.provenance);
  if (adapter === 'node:test' || adapter === 'pytest') return found[item.id] ?? missing;
  return { status: 'pending', reason: 'unsupported' };
}

export async function evaluate(root, directory, cases, python) {
  const groups = Object.groupBy(cases, item => item.provenance.adapter);
  const node = await nodeResults(root, groups['node:test'] ?? [], log => writeFileSync(join(directory, 'node.log'), log));
  const pytest = pytestResults(root, directory, groups.pytest ?? [], python);
  const found = { ...node, ...pytest };
  return cases.map(item => ({ ...item, ...resolveOutcome(item, found) }));
}
