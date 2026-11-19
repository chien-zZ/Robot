import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';

const id = value => typeof value === 'string' || Number.isSafeInteger(value) ? String(value) : '';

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
  function send(event, text) {
    const group = event.kind === 'group';
    const echo = randomUUID();
    const params = { [group ? 'group_id' : 'user_id']: event.chat, message: [{ type: 'text', data: { text } }] };
    return new Promise((resolve, reject) => {
      const done = ok => {
        clearTimeout(timer);
        pending.delete(echo);
        if (ok) {
          console.log(group ? 'QQ 已确认群聊自动回复' : 'QQ 已确认好友私聊自动回复');
          resolve();
        }
        else reject(Error('QQ 未确认送达'));
      };
      const timer = setTimeout(() => done(false), 10000);
      pending.set(echo, done);
      socket.send(JSON.stringify({ action: group ? 'send_group_msg' : 'send_private_msg', params, echo }), error => {
        if (error) done(false);
      });
    });
  }
  socket.on('message', async bytes => {
    try {
      const packet = JSON.parse(bytes.toString());
      if (packet?.echo) return pending.get(packet.echo)?.(packet.status === 'ok' && packet.retcode === 0);
      const event = qqEvent(packet);
      await handle(event, text => send(event, text));
    } catch {
      console.error('QQ 消息处理失败，请检查连接和回复设置');
    }
  });
  socket.on('close', () => { for (const done of pending.values()) done(false); });
}

export function startQQ(handle, env = process.env) {
  const { QQ_TOKEN, QQ_WS_PORT = '3001' } = env;
  if (!QQ_TOKEN) throw Error('QQ 通道需要 NapCat 的 QQ_TOKEN');
  if (!/^\d+$/.test(QQ_WS_PORT) || +QQ_WS_PORT < 1 || +QQ_WS_PORT > 65535) throw Error('QQ_WS_PORT 无效');
  let stopped = false;
  let socket, retry;
  function connect() {
    socket = new WebSocket('ws://127.0.0.1:' + QQ_WS_PORT, {
      headers: { Authorization: 'Bearer ' + QQ_TOKEN }, handshakeTimeout: 10000, maxPayload: 1024 * 1024,
    });
    attach(socket, handle);
    socket.on('open', () => console.log('QQ 已连接 NapCat'));
    socket.on('error', () => console.error('QQ 连接异常，请检查 NapCat、端口及 Token'));
    socket.on('close', () => { if (!stopped) retry = setTimeout(connect, 3000); });
  }
  connect();
  return () => { stopped = true; clearTimeout(retry); socket.terminate(); };
}
