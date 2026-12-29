import { installTracing, openTraceStore } from './agent-trace.mjs';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { accountAuth } from './console-auth.mjs';
import { consoleAccounts } from './console-accounts.mjs';
import { consoleSmtp } from './console-smtp.mjs';
import { ConsoleStore } from './console-store.mjs';
import { provisioner } from './console-provision.mjs';
import { makeFleet } from './console-fleet.mjs';
import { accountNavigation, chatServer, consoleServer } from './console-api.mjs';
import { knowledgeRuntime } from './knowledge-runtime.mjs';
import { travelDemoEnabled } from './travel-demo.mjs';
import { hasWechatRuntime, openWechatRuntime } from './console-wechat.mjs';
import { configureLocalTerminal, host, listenFixed, shellLog } from './console-listener.mjs';
import { createConsolePool, databaseOptions, loadConsoleSettings } from './console-settings.mjs';
import { mcpRuntime } from './mcp-runtime.mjs';
import { temporaryAccess } from './temporary-access.mjs';

const localDev = process.argv.length === 3 && process.argv[2] === '--local-dev';
if (process.argv.length > 2 && !localDev) throw Error('管理台启动命令为 npm start，账号和名单在管理页面配置。');
configureLocalTerminal(localDev);

const root = fileURLToPath(new URL('../', import.meta.url));
const directory = resolve(root, '.qq-console');
const development = localDev ? await import('../local-dev.mjs') : undefined;
const developmentPort = development?.apiPort;
const webChatEnabled = !localDev && process.env.ROBOT_WEB_CHAT === '1';
const travelDemo = travelDemoEnabled();
const { settings, adminPort, webChatPort } = loadConsoleSettings(resolve(directory, 'settings.json'), { developmentPort, webChatEnabled });
const navigation = accountNavigation(development?.apps.admin.port ?? adminPort,
  development?.apps.chat.port ?? (webChatEnabled ? webChatPort : undefined));
const starting = (_req, res) => res.writeHead(503).end('服务正在启动');
const server = createServer(starting);
const chat = webChatEnabled ? createServer(starting) : undefined;
try {
  await listenFixed(server, adminPort);
  if (chat) await listenFixed(chat, webChatPort);
} catch (error) {
  const message = localDev && error.cause?.code !== 'EADDRINUSE' ? '后端监听失败' : error.message;
  shellLog('ERROR', '后端', message);
  process.exit(1);
}
const pool = createConsolePool(settings);
// Recovery treats running jobs as interrupted only after the previous worker has left.
const worker = await pool.connect();
worker.on('error', () => {
  shellLog('ERROR', '后端', '数据库工作进程锁连接已断开');
  process.exit(1);
});
if (!(await worker.query('SELECT pg_try_advisory_lock(4411085) AS acquired')).rows[0].acquired) {
  throw Error('同一数据库已由另一个管理台进程使用。');
}
await pool.query('SELECT revision, smtp_secret FROM console_model');
await pool.query(`
  SELECT credential_version, display_name, avatar, avatar_version, status, must_change_password FROM console_accounts LIMIT 0
`);
await pool.query('SELECT id FROM console_account_events LIMIT 0');
await pool.query('SELECT id FROM mcp_servers LIMIT 0');
if (travelDemo) {
  await pool.query('SELECT employee_id FROM active_console_travel_bindings LIMIT 0');
  await pool.query('SELECT checkpoint_version FROM travel_tasks LIMIT 0');
}
await installTracing(() => openTraceStore(pool, settings.agentTrace));
const priorEnv = resolve(root, '.qq-runtime/compose.env');
const priorFile = resolve(root, 'bot.local.json');
let legacy;
if (existsSync(priorEnv) && existsSync(priorFile)) {
  const account = readFileSync(priorEnv, 'utf8').match(/^QQ_ACCOUNT=(\d+)\s*$/m)?.[1];
  const envPath = resolve(root, '.env');
  if (account) legacy = { account, ...JSON.parse(readFileSync(priorFile, 'utf8')),
    environment: existsSync(envPath) ? parseEnv(readFileSync(envPath, 'utf8')) : {} };
}
const { database, ...connection } = databaseOptions(settings);
const knowledge = knowledgeRuntime({
  pool, connection: { ...connection, dbname: database }, traceCapacity: settings.agentTrace?.capacity, travelDemo,
});
const store = new ConsoleStore(pool, Buffer.from(settings.key, 'hex'), legacy, knowledge);
store.mcp = mcpRuntime(pool, store.key);
await store.initialize(settings.slots.find(slot => slot.id === 'qq-01' && !slot.removing)?.id);
const wechatRuntime = resolve(root, '.wechat-runtime');
const openWechat = setup => openWechatRuntime(root, wechatRuntime, pool, setup);
const wechatEnabled = settings.wechat === undefined ? hasWechatRuntime(wechatRuntime) : Boolean(settings.wechat);
const fleet = makeFleet(settings.slots, directory, store, undefined, wechatEnabled ? await openWechat() : undefined,
  settings.wechat === 'removing');
const smtp = consoleSmtp(store);
const accounts = consoleAccounts(pool);
const interview = temporaryAccess(pool, store.key);
await interview.recover();
const auth = accountAuth(accounts, smtp.sendCode, { temporaryAccess: interview });
const provision = provisioner(root, directory, fleet, store, undefined, openWechat);
const assets = resolve(root, 'frontend/dist');
store.mcp.health.start(() => shellLog('WARN', 'MCP', '服务检查暂时不可用'));
server.off('request', starting);
consoleServer({ fleet, store, accounts, auth, smtp, assets, provision, tracePool: pool, server, includeChat: localDev, knowledge, navigation,
  temporaryAccess: interview });
if (chat) {
  chat.off('request', starting);
  chatServer({ store, assets, server: chat, channel: fleet.web, auth, navigation });
}
process.once('exit', knowledge.kill);
for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  process.once(signal, async () => {
    await Promise.all([knowledge.close(), store.mcp.health.stop()]);
    process.exit(code);
  });
}
knowledge.prewarm().catch(() => shellLog('WARN', '知识库', '工作进程预热失败，后续请求会重新尝试启动'));
shellLog('INFO', '后端', `${localDev ? '管理台与聊天 API' : '管理台'}已启动 http://${host}:${adminPort}/`);
if (chat) shellLog('INFO', '后端', `网页聊天已启动 http://${host}:${webChatPort}/`);
