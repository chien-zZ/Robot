import { installTracing, openTraceStore } from './agent-trace.mjs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { accountAuth } from './console-auth.mjs';
import { consoleAccounts } from './console-accounts.mjs';
import { consoleSmtp } from './console-smtp.mjs';
import { ConsoleStore } from './console-store.mjs';
import { webChannel } from './web-channel.mjs';
import { accountNavigation, chatServer, consoleServer } from './console-api.mjs';
import { knowledgeRuntime } from './knowledge-runtime.mjs';
import { travelDemoEnabled } from './travel-demo.mjs';
import { configureLocalTerminal, host, listenFixed, shellLog } from './console-listener.mjs';
import { createConsolePool, databaseOptions, loadConsoleSettings } from './console-settings.mjs';
import { mcpRuntime } from './mcp-runtime.mjs';
import { temporaryAccess } from './temporary-access.mjs';

const localDev = process.argv.length === 3 && process.argv[2] === '--local-dev';
if (process.argv.length > 2 && !localDev) throw Error('管理台启动命令为 npm start，请在管理台配置模型。');
configureLocalTerminal(localDev);

const root = fileURLToPath(new URL('../', import.meta.url));
const development = localDev ? await import('../local-dev.mjs') : undefined;
const developmentPort = development?.apiPort;
const webChatEnabled = !localDev;
const travelDemo = travelDemoEnabled();
const { settings, adminPort, webChatPort } = loadConsoleSettings(undefined, { developmentPort, webChatEnabled });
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
await pool.query('SELECT id, from_role, to_role FROM console_account_events LIMIT 0');
await pool.query('SELECT token_hash, expires_at, last_active_at FROM console_sessions LIMIT 0');
await pool.query('SELECT hours FROM console_session_policy LIMIT 0');
await pool.query('SELECT id, oauth_hours FROM mcp_servers LIMIT 0');
await pool.query('SELECT access_expires_at, refresh_secret FROM mcp_grants LIMIT 0');
if (travelDemo) {
  await pool.query('SELECT employee_id FROM active_console_travel_bindings LIMIT 0');
  await pool.query('SELECT checkpoint_version FROM travel_tasks LIMIT 0');
}
await installTracing(() => openTraceStore(pool, settings.agentTrace));
const { database, ...connection } = databaseOptions(settings);
const knowledge = knowledgeRuntime({
  pool, connection: { ...connection, dbname: database }, traceCapacity: settings.agentTrace?.capacity, travelDemo,
});
const store = new ConsoleStore(pool, Buffer.from(settings.key, 'hex'), knowledge);
const channel = webChannel(store);
store.mcp = mcpRuntime(pool, store.key);
const smtp = consoleSmtp(store);
const accounts = consoleAccounts(pool);
const interview = temporaryAccess(pool, store.key);
await interview.recover();
const auth = accountAuth(accounts, smtp.sendCode, { temporaryAccess: interview });
const assets = resolve(root, 'frontend/dist');
store.mcp.health.start(() => shellLog('WARN', 'MCP', '服务检查暂时不可用'));
server.off('request', starting);
consoleServer({ channel, store, accounts, auth, smtp, assets, tracePool: pool, server, includeChat: localDev, knowledge, navigation,
  temporaryAccess: interview });
if (chat) {
  chat.off('request', starting);
  chatServer({ store, assets, server: chat, channel, auth, navigation });
}
process.once('exit', knowledge.kill);
for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  process.once(signal, async () => {
    await Promise.all([channel.close(), knowledge.close(), store.mcp.health.stop()]);
    process.exit(code);
  });
}
knowledge.prewarm().catch(() => shellLog('WARN', '知识库', '工作进程预热失败，后续请求会重新尝试启动'));
shellLog('INFO', '后端', `${localDev ? '管理台与聊天 API' : '管理台'}已启动 http://${host}:${adminPort}/`);
if (chat) shellLog('INFO', '后端', `网页聊天已启动 http://${host}:${webChatPort}/`);
