import { api, button, element as el, visibleRows } from './ui.js';
import { confirmation } from './confirmation.js';
import { chatHistory } from './history.js';
import { enhanceSelect } from './select.js';

function contact(ui, row, kind, prompt, history) {
  const { slot, account } = ui.selected;
  const base = 'bots/' + slot;
  const target = { account, kind, target: row.id };
  const display = row.name || row.id;
  const item = el('div', null, 'contact');
  const name = el('div', null, 'contact-name');
  name.title = display;
  const feedback = el('span');
  feedback.setAttribute('role', 'status');
  name.append(el('strong', display), el('small', row.id), feedback);
  const toggle = el('input');
  toggle.type = 'checkbox';
  toggle.checked = row.enabled;
  toggle.setAttribute('role', 'switch');
  toggle.setAttribute('aria-label', display + ' 自动回复');
  const label = el('label', null, 'switch');
  const state = el('span', row.enabled ? '回复已开启' : '回复已关闭');
  toggle.onchange = async () => {
    const enabled = toggle.checked;
    toggle.disabled = true;
    try {
      await api(base + '/toggle', { ...target, enabled });
      row.enabled = enabled;
      state.textContent = enabled ? '回复已开启' : '回复已关闭';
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
  }), 'quiet destructive');
  clear.setAttribute('aria-label', display + ' 清理记忆');
  label.append(state, toggle);
  const actions = el('div', null, 'contact-actions');
  const read = button('聊天记录', () => history.open(target, display), 'quiet');
  read.setAttribute('aria-label', display + ' 聊天记录');
  actions.append(label, read, clear);
  item.append(name, actions);
  return item;
}

export async function directory(ui, filter) {
  const { view, selected, bots } = ui;
  const tools = el('div', null, 'toolbar directory-toolbar');
  const select = el('select');
  select.setAttribute('aria-label', '选择机器人');
  for (const b of bots) {
    const opt = el('option', (b.platform === 'wechat' ? '个人微信' : b.slot.toUpperCase()) + ' · ' + (b.nickname || b.account || '待扫码'));
    opt.value = b.slot;
    select.append(opt);
  }
  select.value = selected.slot;
  select.onchange = () => ui.select(select.value);
  const context = el('label', '机器人账号', 'directory-account');
  context.append(enhanceSelect(select));
  tools.append(context);
  const kinds = el('div', null, 'actions directory-kinds');
  kinds.setAttribute('role', 'group');
  kinds.setAttribute('aria-label', '名单类型');
  for (const [key, name] of [['friends', '好友'], ['groups', '群聊']]) {
    const tab = button(name, () => { filter.kind = key; ui.reload(); }, 'segment');
    tab.setAttribute('aria-pressed', String(filter.kind === key));
    kinds.append(tab);
  }
  const search = el('input');
  search.type = 'search';
  search.placeholder = '搜索名称、备注或号码';
  search.setAttribute('aria-label', search.placeholder);
  search.value = filter.term;
  tools.append(kinds, search);
  const list = el('div', null, 'list');
  const results = el('div', null, 'directory-results');
  list.append(tools, results);
  view.append(list);
  if (!selected.online) {
    const empty = el('div', null, 'empty-state');
    empty.append(
      el('p', '这个实例尚未登录。扫码后即可加载通讯录。'),
      button('前往扫码', () => { location.hash = 'robots'; }, 'primary'),
    );
    results.append(empty);
    return;
  }
  const base = 'bots/' + selected.slot;
  const query = new URLSearchParams({ account: selected.account, kind: filter.kind });
  results.textContent = '正在读取通讯录…';
  let rows;
  try {
    rows = await api(base + '/directory?' + query);
  } catch (error) {
    if (ui.fresh()) results.replaceChildren();
    throw error;
  }
  if (!ui.fresh()) return;
  const prompt = confirmation(ui, 'memory', '确认清理', '正在清理…');
  const history = chatHistory(ui, base);
  view.append(prompt.dialog, history.dialog);
  function render() {
    const result = visibleRows(rows, filter.term);
    results.replaceChildren(el('h2', (filter.kind === 'friends' ? '好友' : '群聊') + ' · ' + result.length, 'section-label'));
    if (!result.length) {
      const empty = el('div', null, 'empty-state');
      empty.append(el('p', filter.term ? '没有匹配的结果，请修改搜索内容。' : '这个账号的列表为空。'));
      if (filter.term) {
        empty.append(button('清除搜索', () => { filter.term = ''; search.value = ''; render(); search.focus(); }));
      }
      results.append(empty);
    }
    if (result.length) {
      const items = el('div', null, 'directory-items');
      items.setAttribute('role', 'region');
      items.setAttribute('aria-label', '回复名单结果');
      for (const row of result) items.append(contact(ui, row, query.get('kind'), prompt, history));
      results.append(items);
    }
  }
  search.oninput = () => { filter.term = search.value; render(); };
  render();
}
