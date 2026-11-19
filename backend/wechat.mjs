import { PuppetService } from 'wechaty-puppet-service';
import { types } from 'wechaty-puppet';
import qr from 'qrcode-terminal';

export function wechatEvent(message, account) {
  if (message.type !== types.Message.Text || !account) return;
  if (!message.roomId && message.listenerId !== account) return;
  return {
    platform: 'wechat', account, id: message.id, sender: message.talkerId,
    kind: message.roomId ? 'group' : 'friend', chat: message.roomId || message.talkerId,
    mentions: Array.isArray(message.mentionIdList) ? message.mentionIdList : [], text: message.text || '',
  };
}

export async function startWechat(handle) {
  const token = process.env.WECHATY_PUPPET_SERVICE_TOKEN;
  if (!token) throw Error('微信通道需要个人微信 Puppet Service 的连接令牌');
  const puppet = new PuppetService({ token });
  let account;
  puppet.on('login', event => { account = event.contactId; console.log('微信已登录'); });
  puppet.on('logout', () => { account = undefined; console.log('微信已退出'); });
  puppet.on('scan', event => { if (event.qrcode) qr.generate(event.qrcode, { small: true }); });
  puppet.on('error', () => console.error('微信连接异常，请检查服务或重新登录'));
  puppet.on('message', async ({ messageId }) => {
    const owner = account;
    if (!owner) return;
    try {
      const event = wechatEvent(await puppet.messagePayload(messageId), owner);
      if (owner !== account) return;
      await handle(event, async text => {
        if (owner !== account) throw Error('微信登录账号已变更');
        await puppet.messageSendText(event.chat, text);
      });
    } catch {
      console.error('微信消息处理失败，请检查连接和回复设置');
    }
  });
  await puppet.start();
  return () => puppet.stop();
}
