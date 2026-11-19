import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { connectQQ } from './qq.mjs';
import { createHandler } from './reply.mjs';
import { problem } from './console-store.mjs';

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

export function makeFleet(slots, directory, store, connect = connectQQ) {
  const clients = new Map();
  const database = join(directory, 'messages.sqlite3');
  function add(slot) {
    if (clients.has(slot.id)) return;
    if (slot.removing) {
      clients.set(slot.id, null);
      return;
    }
    const rules = async event => {
      if (!await store.allowed(slot.id, event)) return null;
      return { qq: { friends: [event.chat], groups: [event.chat] }, reply: await store.model() };
    };
    const handle = createHandler(rules, database, (text, cfg) => store.answer(cfg.reply, text));
    const client = connect((event, send) => handle(event, async text => {
      if ((await current(slot.id)).account !== event.account) return;
      if (await store.allowed(slot.id, event)) await send(text);
    }), { QQ_TOKEN: slot.token, QQ_WS_PORT: String(slot.port) });
    clients.set(slot.id, client);
  }
  slots.forEach(add);

  function clientFor(slot) {
    if (!clients.has(slot)) throw problem(404, '机器人实例不存在');
    const client = clients.get(slot);
    if (!client) throw problem(409, '实例正在删除，请完成删除后再操作');
    return client;
  }

  async function current(slot) {
    const client = clientFor(slot);
    try {
      const status = await client.request('get_status');
      if (!status?.online) throw Error();
      const me = await client.request('get_login_info');
      if (!me?.user_id) throw Error();
      return { account: String(me.user_id), nickname: String(me.nickname || '') };
    } catch { throw problem(503, 'QQ 尚未登录或连接已断开'); }
  }

  async function describe(slot) {
    const bound = await store.binding(slot);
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
    let rows;
    try { rows = await clientFor(slot).request(kind === 'friends' ? 'get_friend_list' : 'get_group_list'); }
    catch { throw problem(502, '读取 QQ 通讯录失败，请重试'); }
    if (!Array.isArray(rows)) throw problem(502, 'QQ 通讯录返回格式异常');
    if ((await current(slot)).account !== account) throw problem(409, '登录账号已改变，请刷新');
    const grants = await store.grants(account, kind);
    return contacts(rows, kind, grants);
  }

  async function qr(slot) {
    clientFor(slot);
    if ((await describe(slot)).online) throw problem(409, 'QQ 已登录');
    return readQr(directory, slot);
  }

  function disconnect(slot) {
    clients.get(slot)?.close();
    clients.set(slot, null);
  }
  return { current, describe, directoryList, qr, add, disconnect, forget: id => clients.delete(id),
    get ids() { return [...clients.keys()]; }, close: () => clients.forEach(client => client?.close()) };
}
