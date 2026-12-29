import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import databaseName from './console-db/database-name.json' with { type: 'json' };
import ports from './console-ports.json' with { type: 'json' };

const validPort = value => Number.isInteger(value) && value >= 1 && value <= 65535;
const nonempty = value => typeof value === 'string' && value.trim().length > 0;

function settingsPath() {
  const directory = process.env.ECHO_CONSOLE_DIR ?? fileURLToPath(new URL('../.echo-console/', import.meta.url));
  if (!isAbsolute(directory)) throw Error('ECHO_CONSOLE_DIR 必须是配置目录的绝对路径。');
  return join(directory, 'settings.json');
}

export function loadConsoleSettings(path = settingsPath(), { developmentPort, webChatEnabled } = {}) {
  let settings;
  try {
    settings = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    const reason = error instanceof SyntaxError ? 'JSON 格式无效'
      : error.code === 'ENOENT' ? '文件不存在，请先执行部署准备' : '无法读取文件';
    throw Error(`无法加载管理台配置 ${path}（${reason}）`);
  }

  const invalid = field => { throw Error(`管理台配置 ${path} 中的 ${field} 无效`); };
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) invalid('根对象');
  const adminPort = developmentPort ?? (settings.port === ports.legacyAdminPort ? ports.defaultAdminPort : settings.port);
  const webChatPort = settings.webChatPort ?? 9090;
  if (!validPort(adminPort)) invalid('port');
  if (webChatEnabled && (!validPort(webChatPort) || webChatPort === adminPort)) invalid('webChatPort（需使用独立有效端口）');
  if (!validPort(settings.databasePort)) invalid('databasePort');
  if (!nonempty(settings.databasePassword)) invalid('databasePassword');
  if (typeof settings.key !== 'string' || !/^[a-f\d]{64}$/iu.test(settings.key)) invalid('key');
  return { settings, adminPort, webChatPort };
}

export function databaseOptions(settings) {
  return {
    host: '127.0.0.1',
    port: settings.databasePort,
    user: 'postgres',
    database: databaseName,
    password: settings.databasePassword,
  };
}

export function createConsolePool(settings) {
  return new pg.Pool({ ...databaseOptions(settings), connectionTimeoutMillis: 3500 });
}
