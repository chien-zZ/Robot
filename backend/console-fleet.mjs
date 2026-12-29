import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { connectQQ } from './qq.mjs';
import { replyRuntime } from './reply.mjs';
import { reviewReply } from './reply-review.mjs';
import { problem } from './http-errors.mjs';
import { startWechat } from './wechat.mjs';
import { webAccount, webConversation } from './web-threads.mjs';

function webChannel(replies, store) {
  const handle = replies.handler(event => ({ web: { friends: [event.chat] }, reply: event.settings }),
    (text, cfg, ...args) => store.answer(cfg.reply, text, ...args), reviewReply, webAccount);
  return {
    threads: replies.threads,
    reserve: (id, thread, messageId) => replies.reserve(webConversation(id, thread), messageId),
    async answer(id, messageId, text, settings, turn, thread, mcpAccess) {
      let answer;
      const saved = (row, db) => turn?.completeSaved ? turn.completeSaved(row, db) : replies.threads.note(id, thread, db);
      // Durable requests release their claim in the same transaction as the terminal status.
      const release = turn?.completeSaved ? undefined : () => replies.release(webConversation(id, thread), messageId);
      const event = { ...webConversation(id, thread), sender: id, id: messageId, text, settings, turn, saved, release, webReserved: true };
      if (!turn?.completeSaved) {
        event.signal = mcpAccess?.signal;
        event.assertWrite = mcpAccess?.assertWrite;
      }
      if (turn?.knowledgeHandoff) event.knowledgeHandoff = turn.knowledgeHandoff;
      if (store.mcp && mcpAccess && !mcpAccess.viewer?.temporary) {
        const actor = { id, version: mcpAccess.credentialVersion, viewer: mcpAccess.viewer };
        event.mcp = (signal, loop) => store.mcp.turn(actor, messageId, signal, loop, turn?.authority?.assertAccess);
        event.mcpDelivery = mcpAccess.delivery;
      }
      await handle(event,
        reply => { if (turn?.signal?.aborted) return false; answer = reply; }, turn ? () => !turn.signal.aborted : undefined);
      if (typeof answer !== 'string') throw problem(502, '网页未收到回复，请重试。');
      return answer;
    },
    reminders: id => replies.reminders.delivered(webAccount, 'web', webAccount, id),
    transcript: (id, thread) => replies.transcript(webConversation(id, thread)),
  };
}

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

function managedHandler(slot, platform, { replies, store, current, accountKey }) {
  const allowed = (event, db) => store.allowed(slot, { ...event, account: accountKey(slot, event.account) }, db);
  const handle = replies.handler(async event => {
    if (!await allowed(event)) return null;
    return { [platform]: { friends: [event.chat], groups: [event.chat] }, reply: await store.model() };
  }, (text, cfg, ...args) => store.answer(cfg.reply, text, ...args), reviewReply, slot);
  return (event, send) => {
    const authorized = async db => await allowed(event, db) && (await current(slot)).account === event.account;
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

async function describeWechat(slot, bound, wechat, removing) {
  const binding = { ...bound, account: bound.account.replace(/^wechat:/, '') };
  if (removing) return { slot, platform: 'wechat', bound: binding, removing: true, online: false, enabled: false };
  const info = await wechat.describe();
  return { slot, platform: 'wechat', bound: binding, ...info, enabled: !!(info.online && bound.enabled && binding.account === info.account) };
}

function directoryActions(directoryList, replies, isWechat) {
  async function requireTarget(slot, account, kind, target) {
    const list = await directoryList(slot, account, kind);
    if (!list.some(item => item.id === target)) throw problem(422, '该联系人或群不属于当前账号');
  }
  function conversation(slot, account, kind, target) {
    const platform = isWechat(slot) ? 'wechat' : 'qq';
    return { platform, account, kind: kind === 'friends' ? 'friend' : 'group', chat: target };
  }
  return {
    requireTarget,
    clearMemory(slot, account, kind, target) {
      return replies.clearMemory(conversation(slot, account, kind, target), () => requireTarget(slot, account, kind, target));
    },
    async transcript(slot, account, kind, target) {
      await requireTarget(slot, account, kind, target);
      return replies.transcript(conversation(slot, account, kind, target));
    },
  };
}

async function readDirectory({ current, clientFor, wechat, store, accountKey }, slot, account, kind) {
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

function fleetDelivery({ clients, wx, current, store, accountKey }) {
  return async item => {
    if (item.platform === 'web' && item.slot === webAccount && item.account === webAccount) return () => {};
    const isWechat = item.slot === wx.adapter?.slot;
    if (item.platform !== (isWechat ? 'wechat' : 'qq') || (isWechat ? !wx.worker : !clients.get(item.slot))) return false;
    if (!await store.allowed(item.slot, { ...item, account: accountKey(item.slot, item.account) })) return false;
    const active = (await current(item.slot)).account;
    if (!active) return null;
    if (active !== item.account) return false;
    const client = isWechat ? await wx.worker : clients.get(item.slot);
    if (!client) return false;
    return () => client.sendReminder(item);
  };
}

function wechatLifecycle(start, revokeReminders) {
  const state = { adapter: undefined, removing: false, worker: undefined };
  return Object.assign(state, {
    attach(adapter, removing = false) {
      state.adapter = adapter;
      state.removing = removing;
      if (!removing) state.worker = start(adapter);
    },
    async stop() {
      const worker = state.worker;
      state.worker = undefined;
      if (worker) await (await worker)();
    },
    async remove() {
      state.removing = true;
      await state.stop();
      await revokeReminders(state.adapter.slot);
      await state.adapter.logout();
    },
    forget() {
      state.adapter?.close?.();
      state.adapter = undefined;
      state.removing = false;
    },
  });
}

export function makeFleet(slots, directory, store, connect = connectQQ, wechat, wechatRemoving = false) {
  const clients = new Map();
  const isWechat = slot => Boolean(wx.adapter && slot === wx.adapter.slot);
  const accountKey = (slot, account) => isWechat(slot) ? 'wechat:' + account : account;
  const replies = replyRuntime(store.pool, store.knowledge?.travelDemo === true);
  const context = { replies, store, current, accountKey };
  function add(slot) {
    if (clients.has(slot.id)) return;
    if (slot.removing) {
      clients.set(slot.id, null);
      return;
    }
    const client = connect(managedHandler(slot.id, 'qq', context), { QQ_TOKEN: slot.token, QQ_WS_PORT: String(slot.port) });
    clients.set(slot.id, client);
  }
  const wx = wechatLifecycle(
    adapter => startWechat(managedHandler(adapter.slot, 'wechat', context), { pool: store.pool, request: adapter.request }),
    slot => replies.reminders.revokeSlot(slot),
  );
  slots.forEach(add);
  if (wechat) wx.attach(wechat, wechatRemoving);
  replies.reminders.start(fleetDelivery({ clients, wx, current, store, accountKey }));

  function clientFor(slot) {
    if (!clients.has(slot)) throw problem(404, '机器人实例不存在');
    const client = clients.get(slot);
    if (!client) throw problem(409, '实例正在删除，请完成删除后再操作');
    return client;
  }

  async function current(slot) {
    if (isWechat(slot) && !wx.removing) return wx.adapter.current();
    const client = clientFor(slot);
    return qqAccount(client);
  }

  async function describe(slot) {
    const bound = await store.binding(slot);
    if (isWechat(slot)) return describeWechat(slot, bound, wx.adapter, wx.removing);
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

  const directoryList = (slot, account, kind) => readDirectory({ current, clientFor, wechat: wx.adapter, store, accountKey }, slot, account, kind);

  async function qr(slot) {
    if (isWechat(slot) && !wx.removing) return wx.adapter.qr();
    clientFor(slot);
    if ((await describe(slot)).online) throw problem(409, 'QQ 已登录');
    return readQr(directory, slot);
  }

  function disconnect(slot) {
    clients.get(slot)?.close();
    clients.set(slot, null);
  }
  return { current, describe, directoryList, web: webChannel(replies, store), ...directoryActions(directoryList, replies, isWechat),
    qr, add, accountKey, disconnect, forget: id => clients.delete(id), attachWechat: wx.attach,
    get wechat() { return wx.removing ? undefined : wx.adapter; },
    get ids() { return wx.adapter ? [...clients.keys(), wx.adapter.slot] : [...clients.keys()]; },
    removeWechat: wx.remove,
    forgetWechat: wx.forget,
    async close() {
      await replies.reminders.stop();
      clients.forEach(client => client?.close());
      await wx.stop();
      wx.forget();
      await replies.close();
    } };
}
