import { api, button, element as el, visibleRows } from './ui.js';
import { confirmation } from './confirmation.js';
import { chatHistory } from './history.js';

function contact(ui, row, kind, prompt, history) {
  const { slot, account } = ui.selected;
  const base = 'bots/' + slot;
  const target = { account, kind, target: row.id };
  const display = row.name || row.id;
  const item = el('div', null, 'contact');
  const name = el('div');
  const feedback = el('span');
  feedback.setAttribute('role', 'status');
  name.append(el('strong', display), el('small', row.id), feedback);
  const toggle = el('input');
  toggle.type = 'checkbox';
  toggle.checked = row.enabled;
  toggle.setAttribute('role', 'switch');
  toggle.setAttribute('aria-label', display + ' 自动回复');
  const label = el('label', null, 'switch');
  const state = el('span', row.enabled ? '已开启' : '已关闭');
  toggle.onchange = async () => {
    const enabled = toggle.checked;
    toggle.disabled = true;
    try {
      await api(base + '/toggle', { ...target, enabled });
      row.enabled = enabled;
      state.textContent = enabled ? '已开启' : '已关闭';
    } catch (error) { toggle.checked = row.enabled; if (ui.fresh()) ui.fail(error); }
    finally { toggle.disabled = false; }
  };
  const group = kind === 'groups';
  const clear = button('清理记忆', () => prompt.open({
    title: '清理' + (group ? '群聊' : '好友') + '“' + display + '”的记忆？',
    paragraphs: [row.id, group ? '将清除这个群的问答记录和所有成员在本群保存的长期偏好。此操作无法撤销。'
      : '将清除与这位好友的问答记录和在此会话保存的长期偏好。此操作无法撤销。'],
    submit: () => api(base + '/clear-memory', { ...target, confirmed: true }),
    done: () => { feedback.textContent = '记忆已清理'; },
  }));
  clear.setAttribute('aria-label', display + ' 清理记忆');
  label.append(state, toggle);
  const actions = el('div', null, 'actions');
  const read = button('聊天记录', () => history.open(target, display));
  read.setAttribute('aria-label', display + ' 聊天记录');
  actions.append(label, read, clear);
  item.append(name, actions);
  return item;
}

export async function directory(ui, filter) {
  const { view, selected, bots } = ui;
  const tools = el('div', null, 'toolbar');
  const select = el('select');
  select.setAttribute('aria-label', '选择机器人');
  for (const b of bots) {
    const opt = el('option', (b.platform === 'wechat' ? '个人微信' : b.slot.toUpperCase()) + ' · ' + (b.nickname || b.account || '待扫码'));
    opt.value = b.slot;
    select.append(opt);
  }
  select.value = selected.slot;
  select.onchange = () => ui.select(select.value);
  tools.append(select);
  for (const [key, name] of [['friends', '好友'], ['groups', '群聊']]) {
    const tab = button(name, () => { filter.kind = key; ui.reload(); }, 'segment');
    tab.setAttribute('aria-pressed', String(filter.kind === key));
    tools.append(tab);
  }
  const search = el('input');
  search.type = 'search';
  search.placeholder = '搜索名称、备注或号码';
  search.setAttribute('aria-label', search.placeholder);
  search.value = filter.term;
  tools.append(search);
  view.append(tools);
  const list = el('div', null, 'list');
  view.append(list);
  if (!selected.online) {
    list.append(el('p', '这个实例尚未登录。扫码后即可加载通讯录。'), button('前往扫码', () => { location.hash = 'robots'; }));
    return;
  }
  const base = 'bots/' + selected.slot;
  const query = new URLSearchParams({ account: selected.account, kind: filter.kind });
  list.textContent = '正在读取通讯录…';
  let rows;
  try {
    rows = await api(base + '/directory?' + query);
  } catch (error) {
    if (ui.fresh()) list.replaceChildren();
    throw error;
  }
  if (!ui.fresh()) return;
  const prompt = confirmation(ui, 'memory', '确认清理', '正在清理…');
  const history = chatHistory(ui, base);
  view.append(prompt.dialog, history.dialog);
  function render() {
    const result = visibleRows(rows, filter.term);
    list.replaceChildren(el('div', (filter.kind === 'friends' ? '好友' : '群聊') + ' · ' + result.length, 'section-label'));
    if (!result.length) list.append(el('p', filter.term ? '没有匹配的结果，请修改搜索内容。' : '这个账号的列表为空。'));
    for (const row of result) {
      list.append(contact(ui, row, query.get('kind'), prompt, history));
    }
  }
  search.oninput = () => { filter.term = search.value; render(); };
  render();
}
