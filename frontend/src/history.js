import { api, button, element as el } from './ui.js';

function message(author, text, outgoing = false) {
  const row = el('li', null, outgoing ? 'chat-message outgoing' : 'chat-message');
  row.append(el('small', author), el('div', text, 'chat-bubble'));
  return row;
}

function renderTurns(turns, group) {
  const messages = el('ol', null, 'chat-messages');
  messages.setAttribute('aria-label', '消息，按从早到晚排列');
  const speakers = new Map();
  for (const { question, reply } of turns) {
    const prefix = group && /^\[群成员 ([a-f0-9]{16})\] /u.exec(question);
    let author = group ? '群成员' : '对方';
    if (prefix) {
      if (!speakers.has(prefix[1])) speakers.set(prefix[1], speakers.size + 1);
      author += ' ' + speakers.get(prefix[1]);
    }
    messages.append(message(author, prefix ? question.slice(prefix[0].length) : question), message('己方 · 机器人', reply, true));
  }
  return messages;
}

export function chatHistory(ui, base) {
  const dialog = el('dialog', null, 'chat-history');
  const heading = el('h2');
  heading.id = 'chat-heading';
  dialog.setAttribute('aria-labelledby', heading.id);
  const close = button('关闭', () => dialog.close());
  const header = el('div', null, 'chat-heading');
  const title = el('div');
  const caption = el('small');
  title.append(caption, heading);
  header.append(title, close);
  const feed = el('div', null, 'chat-feed');
  feed.tabIndex = 0;
  feed.setAttribute('role', 'region');
  feed.setAttribute('aria-label', '聊天内容');
  const stateBox = el('div', null, 'chat-feed-state');
  const status = el('p', null, 'chat-status');
  status.setAttribute('role', 'status');
  stateBox.append(status);
  dialog.append(header, feed);
  let request = 0;

  async function load(target) {
    const version = ++request;
    const active = () => ui.fresh() && dialog.open && request === version;
    status.textContent = '正在读取聊天记录…';
    stateBox.replaceChildren(status);
    feed.replaceChildren(stateBox);
    try {
      const turns = await api(base + '/history?' + new URLSearchParams(target));
      if (!active()) return;
      if (!turns.length) {
        status.textContent = '暂无聊天记录。这里会显示机器人已保存的模型问答。';
        return;
      }
      caption.textContent = '聊天记录 · 已保存 ' + turns.length + ' 轮模型问答';
      feed.replaceChildren(renderTurns(turns, target.kind === 'groups'));
      feed.scrollTop = feed.scrollHeight;
    } catch (error) {
      if (!active()) return;
      if (error.status === 401) {
        dialog.close();
        ui.fail(error);
        return;
      }
      status.textContent = error.status === 403 ? '没有权限查看此会话。' : error.message;
      if (error.status !== 403) stateBox.append(button('重试', () => load(target)));
    }
  }
  return { dialog, open(target, display) {
    caption.textContent = target.kind === 'groups' ? '群聊 · 聊天记录' : '好友 · 聊天记录';
    heading.textContent = display;
    dialog.showModal();
    close.focus();
    return load(target);
  } };
}
