import { api, button, element as el } from './ui.js';
import { confirmation } from './confirmation.js';

export function removeControl(ui) {
  const { selected } = ui;
  const wrapper = el('div', null, 'remove-control');
  const prompt = confirmation(ui, 'remove', '确认删除', '正在删除…');
  const account = selected.account || selected.bound.account;
  const platform = selected.platform === 'wechat' ? '微信' : 'QQ';
  const effect = platform === '微信' ? '删除后将停止自动回复并退出连接服务中的微信登录。聊天记录和回复名单会保留，再次接入需要扫码授权。'
    : '删除后将停止此实例的自动回复，并清除本机登录数据。账号的回复名单会保留，再次接入需要扫码授权。';
  const opener = button(selected.removing ? '继续删除实例' : '删除实例', () => prompt.open({
    title: '删除 ' + selected.slot.toUpperCase() + '？',
    paragraphs: [account ? `关联 ${platform}：${account}` : `此实例尚未绑定 ${platform}。`, effect],
    submit: () => api('bots/' + selected.slot + '/delete', {
      confirmSlot: selected.slot, account: selected.account || '', binding: selected.bound.account,
    }),
    done: ui.reload,
  }));
  wrapper.append(opener, prompt.dialog);
  return wrapper;
}
