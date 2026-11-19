import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import pg from 'pg';
import { ConsoleStore } from './console-store.mjs';
import { provisioner } from './console-provision.mjs';
import { makeFleet } from './console-fleet.mjs';
import { consoleServer } from './console-api.mjs';
import { consoleHub, wechatConsole } from './console-wechat.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const directory = resolve(root, '.qq-console');
const settings = JSON.parse(readFileSync(resolve(directory, 'settings.json'), 'utf8'));
const pool = new pg.Pool({ host: '127.0.0.1', port: settings.databasePort, user: 'postgres',
  database: 'qq_console', password: settings.databasePassword, connectionTimeoutMillis: 3500 });
await pool.query('SELECT revision FROM console_model');
const priorEnv = resolve(root, '.qq-runtime/compose.env');
const priorFile = resolve(root, 'bot.local.json');
let legacy;
if (existsSync(priorEnv) && existsSync(priorFile)) {
  const account = readFileSync(priorEnv, 'utf8').match(/^QQ_ACCOUNT=(\d+)\s*$/m)?.[1];
  const envPath = resolve(root, '.env');
  if (account) legacy = { account, ...JSON.parse(readFileSync(priorFile, 'utf8')),
    environment: existsSync(envPath) ? parseEnv(readFileSync(envPath, 'utf8')) : {} };
}
const store = new ConsoleStore(pool, Buffer.from(settings.key, 'hex'), legacy);
await store.initialize(settings.slots.find(slot => slot.id === 'qq-01' && !slot.removing)?.id);
const wechat = wechatConsole(await consoleHub(resolve(root, '.wechat-runtime')), resolve(directory, 'messages.sqlite3'));
const fleet = makeFleet(settings.slots, directory, store, undefined, wechat);
const password = readFileSync(resolve(directory, 'admin-password.txt'), 'utf8').trim();
if (password.length < 16) throw Error('管理员口令至少需要 16 位');
const provision = provisioner(root, directory, fleet, store);
const server = consoleServer({ fleet, store, password, assets: resolve(root, 'frontend/dist'), provision });
server.listen(settings.port, '127.0.0.1', () => console.log('机器人后台已启动 http://127.0.0.1:' + settings.port));
