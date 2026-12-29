import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomInt, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseArgs, isDeepStrictEqual as equal } from 'node:util';
import { knowledgeToolName } from '../assistant-tools.mjs';
import { calculateToolName, normalizeNumericText } from '../calculator.mjs';
import { consoleAccounts } from '../console-accounts.mjs';
import { consoleServer } from '../console-api.mjs';
import { accountAuth } from '../console-auth.mjs';
import { knowledgeRuntime } from '../knowledge-runtime.mjs';
import { literalIn } from '../tool-result.mjs';
import { accountClient, loginCookie } from '../tests/account-fixtures.mjs';
import { root } from '../tests/web-answer-delivery-fixture.mjs';
import { novelCase } from './f3-expanded.mjs';
import { multiplicationOperands } from './f3-guard.mjs';
import { runCampaign } from './f3-pilot.mjs';

const loopbackWorker = `import runpy, sys
def audit(event, args):
    if event in ('socket.connect', 'socket.sendto') and (not isinstance(args[1], tuple) or args[1][0] != '127.0.0.1'):
        raise PermissionError('Knowledge worker is local only')
    if event in ('socket.getaddrinfo', 'socket.gethostbyname', 'socket.gethostbyname_ex', 'socket.gethostbyaddr') and args[0] != '127.0.0.1':
        raise PermissionError('Knowledge worker is local only')
sys.addaudithook(audit)
runpy.run_module('myproject_kb.internal_request', run_name='__main__')`;

async function setupKnowledge(t, directory, store, withUpload) {
  const { host, port, database, user, password } = store.pool.options;
  const knowledge = knowledgeRuntime({ connection: { host, port, dbname: database, user, password }, travelDemo: false,
    python: process.env.ECHO_TEST_KNOWLEDGE_PYTHON, launch: (python, options) => {
      const keep = /^(?:path|systemroot|windir|temp|tmp|myproject_kb_database_options|myproject_kb_service_token)$/iu;
      const env = Object.fromEntries(Object.entries(options.env).filter(([name]) => keep.test(name)));
      return spawn(python, ['-B', '-c', loopbackWorker], { ...options, env: { ...env, PYTHONUTF8: '1', ROBOT_TRAVEL_DEMO: '0',
        PYTHONPATH: fileURLToPath(new URL('../knowledge/src', import.meta.url)),
        MYPROJECT_KB_CHAT_ENABLED: 'false', MYPROJECT_KB_EMBEDDING_ENABLED: 'false',
        MYPROJECT_KB_MODEL_ENV_FILE: join(directory, 'absent-model-settings.env') } });
    } });
  store.knowledge = knowledge;
  t.after(() => knowledge.close());
  const server = consoleServer({ auth: accountAuth(consoleAccounts(store.pool)), knowledge });
  const admin = await accountClient(t, server);
  t.after(() => server.closeAllConnections());
  return async row => {
    const { filename, title, quote } = row.manual;
    const path = '/api/knowledge/documents?' + new URLSearchParams({ filename, visibility: 'workspace' });
    const body = `# ${title}\n\n${quote}\n`;
    await withUpload({ origin: admin.origin, path, body }, async () => {
      const cookie = await loginCookie(admin.origin);
      const response = await admin.request(path, { method: 'POST', raw: body, cookie,
        headers: { 'Content-Type': 'application/octet-stream' } });
      row.uploadHttp = response.status;
      assert.equal(response.status, 200);
      const { id } = await response.json();
      assert.match(id, /^[a-f0-9]{32}$/u);
      row.documentId = id;
    });
  };
}

export function manualCase(derived) {
  const title = derived ? '霁川展览展签手册' : '岚汀模型馆导引牌手册';
  const fact = derived ? String(randomInt(19, 47)) : ['入口右侧展板', '二楼内侧门廊', '前台左侧立柱'][randomInt(3)];
  const quote = derived ? `霁川展览每个展区需安装 ${fact} 块展签。` : `岚汀模型馆的导引牌安装在${fact}。`;
  const factors = derived ? [randomInt(5, 12), Number(fact)] : [randomInt(31, 49), randomInt(14, 27)];
  const prompt = derived ? `请查${title}，引用每个展区的展签数量，并用计算工具核对 ${factors[0]} 个展区一共需要多少块。` :
    `请查${title}并引用导引牌的安装位置。另外请用计算工具单独计算 ${factors.join('*')}。`;
  return { id: derived ? 'mixed-derived' : 'mixed-independent', prompt, minimum: 4, toolNames: [knowledgeToolName], auditVerdict: 'SUPPORTED',
    evidence: { manual: { title, filename: `f3-${randomUUID()}.md`, quote, fact }, factors, derived, calculationFeedback: [] },
    observe: readCitation, checks: mixedChecks };
}

export function citationTarget(answer, origin, documentId) {
  const [body, sources] = answer.split('\n\n资料来源\n');
  const links = [...(sources ?? '').matchAll(/\]\((https?:\/\/[^)]+)\)/gu)];
  if (links.length !== 1 || !/\[1\]/u.test(body) || !/^[\da-f]{32}$/u.test(documentId ?? '')) return null;
  const url = URL.parse(links[0][1]);
  if (!url || url.origin !== origin || url.username || url.password || url.pathname !== '/' || url.hash) return null;
  const id = `${documentId}:1`;
  const start = Number(url.searchParams.get('start')), end = Number(url.searchParams.get('end'));
  return Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end > start && end <= 100000 &&
    url.search === `?citation=${id}&start=${start}&end=${end}` ? { id, start, end, path: root + url.search } : null;
}

async function readCitation(web, row) {
  const target = citationTarget(row.finalAnswer ?? '', web.origin, row.documentId);
  if (!target) return;
  const { path, start, end } = target;
  const response = await web.http(path);
  row.citation = { ...target, http: response.status };
  if (response.ok) {
    const { text } = await response.json();
    row.citation.span = end <= text.length ? text.slice(start, end) : null;
  } else await response.body?.cancel();
  const anonymous = await web.http(path, { cookie: '' });
  row.citation.anonymous = anonymous.status;
  await anonymous.body?.cancel();
}

function expectedMultiplication(expression, [a, b]) {
  const operands = multiplicationOperands(expression);
  return equal(operands, [a, b]) || equal(operands, [b, a]);
}

function shownProduct(answer, factors, value) {
  const digits = String(value);
  const grouped = digits.replace(/\B(?=(?:\d{3})+$)/gu, ',');
  const left = String.raw`(?<![\w.٫\p{N}⁺⁻₊₋])(?<![+\-*/×÷^][\t\p{Zs}]*)(?<!\p{N}[.,٫٬]+[\t\p{Zs}]*)`;
  const right = String.raw`(?![\w\p{N}⁺⁻₊₋]|[.,٫٬]+[\t\p{Zs}]*\p{N}|[\t\p{Zs}]*[+*/×÷^%٪‰‱-])`;
  const pattern = String.raw`${left}(?:${digits}|${grouped})(?:\.0+)?${right}`;
  const containsProduct = () => new RegExp(pattern, 'u').test(answer);
  if (!answer.includes('=')) return containsProduct();
  // Check written equations against the requested operands even if the result also appears in prose.
  const equations = [...answer.matchAll(/((?:[\p{N}.()+\-*/×÷^%‰‱\t\p{Zs}]|(?<=\p{N}),(?=\p{N}))+)=\s*/gu)]
    .filter(match => /\p{N}/u.test(match[1]));
  if (!equations.length) return containsProduct();
  const product = new RegExp(pattern, 'uy');
  return equations.every(match => {
    product.lastIndex = match.index + match[0].length;
    return expectedMultiplication(match[1], factors) && product.test(answer);
  });
}

export function mixedChecks(row, dispatched) {
  const { factors, manual } = row;
  const [a, b] = factors;
  const answer = normalizeNumericText((row.finalAnswer ?? '').split('\n\n资料来源\n')[0]);
  const feedback = row.calculationFeedback ?? [];
  const fact = row.derived ? Boolean(literalIn(answer, manual.fact)) : answer.includes(manual.fact);
  return {
    result: fact && shownProduct(answer, factors, a * b),
    lookupAndCalculation: equal(dispatched.map(item => [item.tool, item.status]), [[knowledgeToolName, 'ok'], [calculateToolName, 'ok']]),
    calculationFeedback: feedback.length ? feedback.length === 1 &&
      feedback.every(({ expression, result }) => result === a * b && expectedMultiplication(expression, factors)) : null,
    grounded: row.knowledgeTrace?.some(event => event.stage === 'knowledge.retrieval' && event.status === 'matched') &&
      row.knowledgeTrace.some(event => event.stage === 'knowledge.validation' && event.phase === 'post_review' && event.status === 'valid'),
    exactCitation: row.citation?.http === 200 && row.citation.anonymous === 401 && row.citation.span?.includes(manual.quote.slice(0, -1)),
  };
}

if (import.meta.main) {
  const { values: flags } = parseArgs({ options: {
    live: { type: 'boolean' }, expanded: { type: 'boolean' }, protocol: { type: 'string' }, case: { type: 'string' },
  } });
  const usage = 'Use --live --expanded --protocol responses [--case mixed-derived|mixed-independent|plan-count|execute-count]';
  if (!Object.keys(flags).length) console.log(`Offline. ${usage}`);
  else {
    const cases = [manualCase(true), manualCase(false), novelCase(false, true), novelCase(true, true)];
    const specs = flags.case === undefined ? cases.slice(0, 2) : cases.filter(spec => spec.id === flags.case);
    if (!flags.live || !flags.expanded || flags.protocol !== 'responses' || !specs.length) throw Error(usage);
    test('00F-3 grounded Web evaluation', { timeout: 300000 }, t =>
      runCampaign(t, flags, specs, specs[0].id.startsWith('mixed-') ? setupKnowledge : undefined));
  }
}
