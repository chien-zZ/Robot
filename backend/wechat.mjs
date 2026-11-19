import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { startWechatHealth } from './wechat-health.mjs';

const path = '/accounts/robot';

export function wechatEvent(msg, thread, owner) {
  if (!owner || msg.direction !== 'incoming' || msg.type !== 1 || msg.recall || !msg.body || !msg.senderId) return;
  if (thread.accountId !== msg.accountId || thread.id !== msg.threadId) return;
  const group = thread.kind === 'group';
  if (!group && (thread.kind !== 'direct' || msg.senderId !== msg.threadId)) return;
  const at = msg.mentions;
  return {
    platform: 'wechat', account: owner, chat: msg.threadId, sender: msg.senderId, id: msg.id,
    kind: group ? 'group' : 'friend', text: msg.body,
    mentions: at?.state === 'known' && at.self === true && at.all === false ? [owner] : [],
  };
}

// Locate the oldest retained position after the hub's event retention window has elapsed.
async function retainedCursor(page, cursor) {
  let low = BigInt(cursor), high = low + 1n;
  const expired = async position => {
    try { await page(position, 1); return false; }
    catch (error) { if (error.status === 410) return true; throw error; }
  };
  while (await expired(high)) { low = high; high *= 2n; }
  while (high - low > 1n) {
    const mid = (low + high) / 2n;
    if (await expired(mid)) low = mid;
    else high = mid;
  }
  return high.toString();
}

async function dispatch(data, account, scope, api, handle) {
  const lookup = async resource => {
    try { return await api(path + resource); }
    catch (error) {
      if (error.status !== 404 && error.status !== 410) throw error;
      console.warn('微信事件对应的记录已不可读取，跳过该条');
    }
  };
  const msg = await lookup('/messages/' + encodeURIComponent(data.messageId));
  if (!msg) return;
  if (msg.accountId !== account.id || msg.threadId !== data.threadId || msg.id !== data.messageId) throw Error('微信消息身份不一致');
  if (msg.direction !== 'incoming' || msg.type !== 1) return;
  const thread = await lookup('/threads/' + encodeURIComponent(msg.threadId));
  if (!thread) return;
  const event = wechatEvent(msg, thread, account.ownUsername);
  if (!event) return;
  await handle(event, async text => {
    const current = await api(path);
    if (!current.authenticated || current.connection !== 'online' || current.ownUsername !== event.account) throw Error('微信登录已变更');
    const key = createHash('sha256').update(JSON.stringify([scope, event.chat, event.id])).digest('hex');
    const receipt = await api(path + '/sends', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
      body: JSON.stringify({ kind: 'text', threadId: event.chat, text }),
    });
    if (receipt.accountId !== account.id || receipt.destination !== event.chat || !['queued', 'submitting', 'accepted'].includes(receipt.state)) {
      throw Error('微信回复未获受理，请检查原会话');
    }
    console.log('微信回复已提交：' + receipt.state);
  });
}

export async function startWechat(handle, {
  database, listIds = false, base = 'http://127.0.0.1:6174/v1', token = process.env.AGENT_WECHAT_TOKEN,
  interval = 1500, healthPort = process.env.WECHAT_HEALTH_PORT, request,
} = {}) {
  if (!token && !request) throw Error('请先运行 python scripts/setup_wechat.py 初始化本机微信连接');
  const controller = new AbortController();
  const signal = controller.signal;
  const db = new DatabaseSync(database);
  db.exec('PRAGMA busy_timeout=5000');
  db.exec('CREATE TABLE IF NOT EXISTS wx_progress (scope TEXT PRIMARY KEY, cursor TEXT NOT NULL, since INTEGER NOT NULL)');
  const register = db.prepare("INSERT OR IGNORE INTO wx_progress VALUES (?, '0', ?)");
  const read = db.prepare('SELECT cursor, since FROM wx_progress WHERE scope=?');
  const update = db.prepare('UPDATE wx_progress SET cursor=? WHERE scope=? AND CAST(cursor AS INTEGER)<CAST(? AS INTEGER)');
  const started = Date.now();
  let healthyAt = 0, previous = '';
  const closeHealth = healthPort && !listIds ? await startWechatHealth(Number(healthPort), () => Date.now() - healthyAt < 60000) : undefined;
  async function api(path, options = {}) {
    if (request) return request(path, { ...options, signal });
    const response = await fetch(base + path, {
      ...options, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
      headers: { Authorization: 'Bearer ' + token, ...options.headers },
    });
    if (!response.ok) throw Object.assign(Error('微信本地 API 返回 HTTP ' + response.status), { status: response.status });
    return response.json();
  }
  const page = (cursor, limit = 50) => api(path + '/events?after=' + cursor + '&limit=' + limit);
  async function poll() {
    const account = await api(path);
    if (account.id !== 'robot' || !account.ownUsername || !account.authenticated || account.connection !== 'online') {
      throw Error('微信等待扫码或重新连接');
    }
    const { serverId } = await api('/status');
    if (!serverId) throw Error('微信服务未返回实例标识');
    const owner = account.ownUsername;
    const scope = JSON.stringify([serverId, account.id, owner]);
    register.run(scope, started);
    const { cursor, since } = read.get(scope);
    const advance = value => update.run(value, scope, value);
    let batch;
    try { batch = await page(cursor); }
    catch (error) {
      if (error.status !== 410) throw error;
      advance(await retainedCursor(page, cursor));
      console.warn('微信事件已过保留期，从仍可读取的位置继续');
      return true;
    }
    for (const item of batch.items) {
      if (!/^\d+$/.test(item.cursor)) throw Error('微信事件位置无效');
      if (item.kind === 'message.committed' && item.data.origin === 'live' && Date.parse(item.createdAt) >= since) {
        await dispatch(item.data, account, scope, api, handle);
      }
      advance(item.cursor);
    }
    healthyAt = Date.now();
    return batch.items.length === 50;
  }
  async function run() {
    while (!signal.aborted) {
      let busy = false;
      let status = '微信已连接';
      try { busy = await poll(); }
      catch (error) {
        if (signal.aborted) break;
        healthyAt = 0;
        status = error.message;
      }
      if (status !== previous) console.log(status);
      previous = status;
      if (!busy) await sleep(interval, undefined, { signal }).catch(() => {});
    }
  }
  const running = run();
  return async () => {
    controller.abort();
    await running;
    closeHealth?.();
    db.close();
  };
}
