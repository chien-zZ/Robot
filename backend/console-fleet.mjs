import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { connectQQ } from './qq.mjs';
import { createHandler } from './reply.mjs';
import { problem } from './console-store.mjs';
import { startWechat } from './wechat.mjs';

async function qrAge(directory, slot) {
  return stat(join(directory, slot, 'cache', 'qrcode.png'))
    .then(info => Date.now() - info.mtimeMs, () => Infinity);
}

async function readQr(directory, slot) {
  try {
    if (await qrAge(directory, slot) > 125000) throw Error();
    return await readFile(join(directory, slot, 'cache', 'qrcode.png'));
  } catch { throw problem(503, '正在等待新的二维码，请稍后刷新'); }
}

function contacts(rows, kind, grants) {
  return rows.map(row => {
    const id = String(kind === 'friends' ? row.user_id : row.group_id);
    return { id, name: row.remark || row.group_name || row.nickname || '', nickname: row.nickname || '', enabled: grants.has(id) };
  });
}

function managedHandler(slot, platform, { database, store, current, accountKey }) {
  const allowed = event => store.allowed(slot, { ...event, account: accountKey(slot, event.account) });
  const handle = createHandler(async event => {
    if (!await allowed(event)) return null;
    return { [platform]: { friends: [event.chat], groups: [event.chat] }, reply: await store.model() };
  }, database, (text, cfg, history, instructions) => store.answer(cfg.reply, text, history, instructions));
  return (event, send) => {
    const authorized = async () => (await current(slot)).account === event.account && await allowed(event);
    return handle(event, async text => {
      if (!await authorized()) return false;
      await send(text);
    }, authorized);
  };
}

async function qqAccount(client) {
  try {
    const status = await client.request('get_status');
    if (!status?.online) throw Error();
    const me = await client.request('get_login_info');
    if (!me?.user_id) throw Error();
    return { account: String(me.user_id), nickname: String(me.nickname || '') };
  } catch { throw problem(503, 'QQ 尚未登录或连接已断开'); }
}

async function describeWechat(slot, bound, wechat) {
  const info = await wechat.describe();
  const binding = { ...bound, account: bound.account.replace(/^wechat:/, '') };
  return { slot, platform: 'wechat', bound: binding, ...info, enabled: !!(info.online && bound.enabled && binding.account === info.account) };
}

export function makeFleet(slots, directory, store, connect = connectQQ, wechat) {
  const clients = new Map();
  const database = join(directory, 'messages.sqlite3');
  const accountKey = (slot, account) => slot === wechat?.slot ? 'wechat:' + account : account;
  const context = { database, store, current, accountKey };
  function add(slot) {
    if (clients.has(slot.id)) return;
    if (slot.removing) {
      clients.set(slot.id, null);
      return;
    }
    const client = connect(managedHandler(slot.id, 'qq', context), { QQ_TOKEN: slot.token, QQ_WS_PORT: String(slot.port) });
    clients.set(slot.id, client);
  }
  slots.forEach(add);
  const worker = wechat && startWechat(managedHandler(wechat.slot, 'wechat', context), { database, request: wechat.request, healthPort: 0 });

  function clientFor(slot) {
    if (!clients.has(slot)) throw problem(404, '机器人实例不存在');
    const client = clients.get(slot);
    if (!client) throw problem(409, '实例正在删除，请完成删除后再操作');
    return client;
  }

  async function current(slot) {
    if (slot === wechat?.slot) return wechat.current();
    const client = clientFor(slot);
    return qqAccount(client);
  }

  async function describe(slot) {
    const bound = await store.binding(slot);
    if (slot === wechat?.slot) return describeWechat(slot, bound, wechat);
    if (clients.get(slot) === null) return { slot, bound, removing: true, online: false, enabled: false };
    try {
      const me = await current(slot);
      return { slot, bound, ...me, online: true, enabled: me.account === bound.account && bound.enabled };
    } catch (error) {
      if (error.status !== 503) throw error;
      const age = await qrAge(directory, slot);
      return { slot, bound, online: false, enabled: false, awaitingScan: age <= 125000 };
    }
  }

  async function directoryList(slot, account, kind) {
    if (!['friends', 'groups'].includes(kind)) throw problem(422, '未知的名单类型');
    if ((await current(slot)).account !== account) throw problem(409, '登录账号已改变，请刷新');
    if (slot === wechat?.slot) {
      if (!account) throw problem(409, '请先登录微信');
      const rows = await wechat.directoryList(kind);
      if ((await current(slot)).account !== account) throw problem(409, '微信账号已改变，请刷新');
      const grants = await store.grants(accountKey(slot, account), kind);
      return rows.map(row => ({ ...row, enabled: grants.has(row.id) }));
    }
    let rows;
    try { rows = await clientFor(slot).request(kind === 'friends' ? 'get_friend_list' : 'get_group_list'); }
    catch { throw problem(502, '读取 QQ 通讯录失败，请重试'); }
    if (!Array.isArray(rows)) throw problem(502, 'QQ 通讯录返回格式异常');
    if ((await current(slot)).account !== account) throw problem(409, '登录账号已改变，请刷新');
    const grants = await store.grants(account, kind);
    return contacts(rows, kind, grants);
  }

  async function qr(slot) {
    if (slot === wechat?.slot) return wechat.qr();
    clientFor(slot);
    if ((await describe(slot)).online) throw problem(409, 'QQ 已登录');
    return readQr(directory, slot);
  }

  function disconnect(slot) {
    clients.get(slot)?.close();
    clients.set(slot, null);
  }
  return { current, describe, directoryList, qr, add, accountKey, wechat, disconnect, forget: id => clients.delete(id),
    get ids() { return wechat ? [...clients.keys(), wechat.slot] : [...clients.keys()]; },
    async close() { clients.forEach(client => client?.close()); if (worker) await (await worker)(); } };
}
