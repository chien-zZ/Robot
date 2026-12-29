import { AsyncLocalStorage } from 'node:async_hooks';
import { record, traceId } from './agent-trace.mjs';
import { localTerminalEnabled } from './console-listener.mjs';
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { outgoingReply } from './reply.mjs';

const id = value => typeof value === 'string' || Number.isSafeInteger(value) ? String(value) : '';

function sendText(request, group, chat, text) {
  const message = [{ type: 'text', data: { text: outgoingReply(text) } }];
  return request(group ? 'send_group_msg' : 'send_private_msg', { [group ? 'group_id' : 'user_id']: chat, message });
}

export function qqEvent(packet) {
  if (packet?.post_type !== 'message' || !Array.isArray(packet.message)) return;
  const group = packet.message_type === 'group';
  if (!group && (packet.message_type !== 'private' || packet.sub_type !== 'friend')) return;
  const segments = packet.message;
  const text = segments.filter(s => s?.type === 'text').map(s => s.data?.text ?? '').join('');
  const mentions = segments.filter(s => s?.type === 'at').map(s => id(s.data?.qq));
  if (!text.trim() && !mentions.length) return;
  return {
    platform: 'qq', account: id(packet.self_id), sender: id(packet.user_id), id: id(packet.message_id),
    kind: group ? 'group' : 'friend', chat: id(group ? packet.group_id : packet.user_id), mentions, text,
  };
}

function attach(socket, handle) {
  const pending = new Map();
  function request(action, params = {}) {
    if (socket.readyState !== WebSocket.OPEN) {
      record('channel', 'offline');
      return Promise.reject(Error('QQ 连接不可用'));
    }
    const echo = randomUUID();
    return new Promise((resolve, reject) => {
      const done = AsyncLocalStorage.bind(packet => {
        clearTimeout(timer);
        pending.delete(echo);
        if (action === 'send_group_msg' || action === 'send_private_msg') {
          record('delivery', packet ? packet.status === 'ok' && packet.retcode === 0 ? 'confirmed' : 'rejected' : 'unconfirmed',
            { action, retcode: Number.isInteger(packet?.retcode) ? packet.retcode : undefined });
        }
        if (packet?.status === 'ok' && packet.retcode === 0) resolve(packet.data);
        else reject(Error('QQ 接口未确认操作'));
      });
      const timer = setTimeout(() => done(null), 10000);
      pending.set(echo, done);
      if (action === 'send_group_msg' || action === 'send_private_msg') record('delivery', 'submitted', { action }, params.message);
      socket.send(JSON.stringify({ action, params, echo }), error => { if (error) done(null); });
    });
  }
  async function send(event, text) {
    const group = event.kind === 'group';
    await sendText(request, group, event.chat, text);
    if (!localTerminalEnabled || !traceId()) console.log(group ? 'QQ 已确认群聊自动回复' : 'QQ 已确认好友私聊自动回复');
  }
  socket.on('message', async bytes => {
    try {
      const packet = JSON.parse(bytes.toString());
      if (packet?.echo) return pending.get(packet.echo)?.(packet);
      const event = qqEvent(packet);
      await handle(event, text => send(event, text));
    } catch {
      console.error('QQ 消息处理失败，请检查连接和回复设置');
    }
  });
  socket.on('close', () => { for (const done of pending.values()) done(null); });
  return request;
}

export function connectQQ(handle, env = process.env) {
  const { QQ_TOKEN, QQ_WS_PORT = '3001' } = env;
  if (!QQ_TOKEN) throw Error('QQ 通道需要 NapCat 的 QQ_TOKEN');
  if (!/^\d+$/.test(QQ_WS_PORT) || +QQ_WS_PORT < 1 || +QQ_WS_PORT > 65535) throw Error('QQ_WS_PORT 无效');
  let stopped = false, offline = false;
  let socket, retry, rpc;
  function connect() {
    socket = new WebSocket('ws://' + (env.QQ_WS_HOST || '127.0.0.1') + ':' + QQ_WS_PORT, {
      headers: { Authorization: 'Bearer ' + QQ_TOKEN }, handshakeTimeout: 10000, maxPayload: 1024 * 1024,
    });
    rpc = attach(socket, handle);
    socket.on('open', () => { offline = false; console.log('QQ 已连接 NapCat'); });
    socket.on('error', () => {
      if (!offline) console.error('QQ 连接尚不可用，请检查登录状态、端口及 Token');
      offline = true;
    });
    socket.on('close', () => { if (!stopped) retry = setTimeout(connect, 3000); });
  }
  connect();
  return {
    request: (...args) => rpc(...args),
    async sendReminder(item) {
      const request = rpc;
      const account = await request('get_login_info');
      if (id(account?.user_id) !== item.account) throw Error('QQ 登录已变更');
      await sendText(request, false, item.chat, '提醒：' + item.text);
    },
    close() { stopped = true; clearTimeout(retry); socket.terminate(); },
  };
}
