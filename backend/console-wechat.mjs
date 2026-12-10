import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseEnv, promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { problem } from './http-errors.mjs';
import { startWindowsWechat } from './wechat-windows.mjs';

const root = '/accounts/robot';
export const wechatSlot = 'wechat-01';
const terminal = new Set(['failed', 'rejected', 'cancelled', 'expired', 'needs_login', 'succeeded']);
const safeCode = code => typeof code === 'string' && /^[a-z0-9_]{1,80}$/.test(code) ? code : '';

export function hasWechatRuntime(runtime) {
  return existsSync(join(runtime, 'console.env')) || (process.platform === 'win32' && existsSync(join(runtime, 'windows', 'console.env')));
}

export async function openWechatRuntime(project, runtime, pool, setup = false) {
  if (setup && !hasWechatRuntime(runtime)) {
    const python = process.platform === 'win32' ? 'python' : 'python3';
    await promisify(execFile)(python, [join(project, 'scripts/setup_wechat.py')], { cwd: project, timeout: 180000, windowsHide: true });
  }
  return wechatConsole(await consoleHub(runtime), pool);
}

export async function consoleHub(runtime) {
  const dir = join(runtime, 'windows');
  const credentials = join(dir, 'console.env');
  if (process.platform !== 'win32' || !existsSync(credentials)) return hubRequest(join(runtime, 'console.env'));
  const address = parseEnv(await readFile(credentials, 'utf8')).WECHAT_LISTEN || '';
  if (!/^127\.0\.0\.1:[1-9]\d{0,4}$/.test(address) || Number(address.split(':')[1]) > 65535) {
    return async () => { throw problem(503, '微信服务地址必须是本机回环地址和有效端口'); };
  }
  try {
    await startWindowsWechat(dir, address);
  } catch { console.error('微信服务启动检查失败，请重新运行 Windows 原生微信部署命令'); }
  return hubRequest(credentials, address, true);
}

export function hubRequest(credentials, address = '127.0.0.1:16174', windows = false) {
  return async (path, options = {}, image = false) => {
    let token;
    try { token = parseEnv(await readFile(credentials, 'utf8')).AGENT_WECHAT_TOKEN; } catch {}
    if (!token) throw problem(503, '请先在部署机器运行 python scripts/setup_wechat.py');
    const timeout = AbortSignal.timeout(7000);
    const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
    let response;
    try {
      response = await fetch('http://' + address + '/v1' + path, {
        ...options, signal, redirect: 'error', headers: { ...options.headers, Authorization: 'Bearer ' + token },
      });
    } catch {
      const reason = windows ? '本机微信服务连接失败，请重新运行 Windows 原生微信部署命令后重试' : '微信服务连接失败或超时，请检查微信容器后重试';
      throw problem(503, reason);
    }
    if (!response.ok) {
      const code = safeCode((await response.json().catch(() => null))?.error?.code);
      const denied = [401, 403].includes(response.status);
      const reason = denied ? '微信服务拒绝管理凭据' : '微信服务请求失败';
      throw problem(denied ? 502 : response.status, reason + '（' + (code || 'HTTP ' + response.status) + '）');
    }
    if (!image) return response.json();
    if (!response.headers.get('content-type')?.startsWith('image/png')) throw problem(502, '微信服务未返回二维码图片');
    return Buffer.from(await response.arrayBuffer());
  };
}

function loginState(op) {
  if (!op) return { state: 'idle', message: '获取二维码后，用手机微信扫码。' };
  const state = op.state;
  const labels = { awaiting_scan: '等待微信扫码', awaiting_approval: '请在手机微信确认登录', expired: '二维码已过期',
    rejected: '手机端拒绝了本次登录', cancelled: '登录已取消', needs_login: '需要重新登录', succeeded: '登录会话已结束' };
  const code = safeCode(op.result?.code || op.result?.reason);
  const message = state === 'failed' ? '取码或登录失败' + (code ? '（' + code + '）' : '') : labels[state] || '正在获取微信二维码…';
  const detail = code === 'login_failed' ? '。微信服务未提供更具体的原因。' : '';
  return { state, message: message + detail, canRetry: terminal.has(state), generation: op.result?.qrGeneration };
}

export function wechatConsole(request, pool) {
  const last = async () => (await pool.query('SELECT operation FROM wx_login WHERE slot=1')).rows[0]?.operation;
  const operation = id => root + '/operations/' + encodeURIComponent(id);
  async function attempt(id) {
    if (!id || id.startsWith('pending:')) return null;
    try { return await request(operation(id)); }
    catch (error) { if (![404, 410].includes(error.status)) throw error; return null; }
  }
  async function current() {
    const me = await request(root);
    if (me.id === 'robot' && me.authenticated && me.connection === 'online' && me.ownUsername) return { account: me.ownUsername };
    return { account: '' };
  }
  async function describe() {
    try {
      const me = await current();
      if (me.account) return { ...me, online: true };
      const login = loginState(await attempt(await last()));
      return { online: false, login, awaitingScan: login.state === 'awaiting_scan' };
    } catch (e) { return { online: false, login: { state: 'error', message: e.message, canRetry: true } }; }
  }
  async function login() {
    if ((await current()).account) throw problem(409, '微信已登录');
    const previous = await last();
    const prior = await attempt(previous);
    if (prior && !terminal.has(prior.state)) return;
    const key = previous?.startsWith('pending:') ? previous.slice(8) : randomUUID();
    const pending = 'pending:' + key;
    const claim = await pool.query(`INSERT INTO wx_login VALUES (1,$1)
      ON CONFLICT (slot) DO UPDATE SET operation=excluded.operation WHERE wx_login.operation=$2`, [pending, previous ?? null]);
    if (!claim.rowCount) return;
    const op = await request(root + '/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify({ strategy: 'qr' }),
    });
    if (!op.id || op.accountId !== 'robot' || op.kind !== 'login') throw problem(502, '微信服务未返回有效登录任务');
    await pool.query('UPDATE wx_login SET operation=$1 WHERE slot=1 AND operation=$2', [op.id, pending]);
  }
  async function qr() {
    const op = await attempt(await last());
    if (op?.state !== 'awaiting_scan') throw problem(409, loginState(op).message);
    return request(operation(op.id) + '/qr', {}, true);
  }
  async function logout() {
    const { rows: [{ operation: key }] } = await pool.query(`INSERT INTO wx_login VALUES (2,$1)
      ON CONFLICT (slot) DO UPDATE SET operation=wx_login.operation RETURNING operation`, [randomUUID()]);
    let op = await request(root + '/logout', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: '{}',
    });
    if (!op.id || op.accountId !== 'robot' || op.kind !== 'logout') throw problem(502, '微信服务未返回有效退出任务');
    for (let retry = 0; !terminal.has(op.state) && retry < 8; retry += 1) {
      await delay(250);
      op = await request(operation(op.id));
    }
    if (op.state !== 'succeeded') {
      if (terminal.has(op.state)) await pool.query('DELETE FROM wx_login WHERE slot=2 AND operation=$1', [key]);
      throw problem(503, '微信退出尚未确认，请继续删除');
    }
    if ((await request(root)).authenticated) throw problem(503, '微信仍在登录状态，请继续删除');
    await pool.query(`WITH settled AS (DELETE FROM wx_login WHERE slot=2 AND operation=$1 RETURNING slot)
      DELETE FROM wx_login WHERE slot=1 AND EXISTS (SELECT 1 FROM settled)`, [key]);
  }
  async function directoryList(kind) {
    const rows = [];
    const seen = new Set();
    let cursor = '';
    do {
      if (seen.has(cursor)) throw problem(502, '微信通讯录分页位置重复，请重试');
      seen.add(cursor);
      const query = new URLSearchParams({ limit: '200' });
      if (cursor) query.set('cursor', cursor);
      const page = await request(root + (kind === 'friends' ? '/contacts?' : '/groups?') + query);
      for (const row of page.items) {
        if (kind === 'friends' && row.relation !== 'friend') continue;
        rows.push({ id: row.id, name: row.displayName || '', nickname: row.nickname || '' });
      }
      cursor = page.nextCursor;
    } while (cursor);
    return rows;
  }
  return { slot: wechatSlot, request, current, describe, login, logout, qr, directoryList };
}
