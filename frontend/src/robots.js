import { api, button, element as el, status } from './ui.js';
import { removeControl } from './remove.js';
import { enhanceSelect } from './select.js';

function accountList(ui) {
  const { bots, selected, select, run } = ui;
  const list = el('section', null, 'account-list');
  list.setAttribute('aria-labelledby', 'account-list-title');
  const bar = el('div', null, 'section-label');
  const platform = el('select');
  platform.setAttribute('aria-label', '实例平台');
  for (const [value, label] of [['qq', 'QQ'], ['wechat', '微信']]) {
    const option = el('option', label);
    option.value = value;
    option.disabled = value === 'wechat' && bots.some(bot => bot.platform === 'wechat');
    platform.append(option);
  }
  const addLabel = () => '添加 ' + platform.selectedOptions[0].textContent + ' 实例';
  const add = button('添加 QQ 实例', () => run(async () => {
    add.disabled = platform.disabled = true;
    add.textContent = '正在启动…';
    try { const result = await api('bots/add', { platform: platform.value }); select(result.slot); }
    finally { add.disabled = platform.disabled = false; add.textContent = addLabel(); }
  }), 'primary');
  platform.onchange = () => { add.textContent = addLabel(); };
  const actions = el('div', null, 'actions');
  actions.append(enhanceSelect(platform), add);
  const title = el('h2', '账号实例 · ' + bots.length);
  title.id = 'account-list-title';
  bar.append(title, actions);
  list.append(bar);
  if (!bots.length) {
    list.append(el('p', '当前尚无受管实例，请在右上方选择平台并添加。', 'robot-empty-hint'));
    return list;
  }
  const rows = el('div', null, 'account-rows');
  rows.setAttribute('role', 'region');
  rows.setAttribute('aria-label', '机器人账号列表');
  const table = el('table', null, 'account-table');
  table.setAttribute('aria-labelledby', title.id);
  const header = table.createTHead().insertRow();
  for (const label of ['实例名称', '平台', '状态']) {
    const cell = el('th', label);
    cell.scope = 'col';
    header.append(cell);
  }
  const body = table.createTBody();
  for (const bot of bots) {
    const row = body.insertRow();
    const wx = bot.platform === 'wechat';
    const name = bot.nickname || (wx ? '个人微信' : bot.slot.toUpperCase());
    const choose = button('', () => select(bot.slot), 'robot-select');
    choose.setAttribute('aria-pressed', String(bot.slot === selected?.slot));
    choose.append(el('strong', name));
    if (bot.account) choose.append(el('small', bot.account));
    row.insertCell().append(choose);
    row.insertCell().textContent = wx ? '微信' : 'QQ';
    row.insertCell().append(el('span', status(bot), bot.online && bot.enabled && !bot.removing ? 'tag active' : 'tag'));
  }
  rows.append(table);
  list.append(rows);
  return list;
}

function scanPanel(ui, panel, path, wx) {
  const { bots, selected, fresh } = ui;
  const holder = el('div', '正在获取登录二维码…', 'qr');
  const help = el('div');
  const message = el('p', selected.login?.message || '请选择要绑定此实例的账号，扫码后在手机上确认登录。');
  message.setAttribute('role', 'status');
  help.append(el('h3', wx ? '使用手机微信扫码' : '使用手机 QQ 扫码'), message);
  const block = el('div', null, 'scan');
  if (!wx || selected.awaitingScan) block.append(holder);
  block.append(help);
  panel.append(block);
  async function refreshQr() {
    try {
      const res = await fetch('/api/' + path + '/qr', { cache: 'no-store' });
      if (!res.ok) {
        const data = await res.json();
        throw Object.assign(Error(data.message), { status: res.status });
      }
      const blob = await res.blob();
      if (!fresh()) return;
      const url = URL.createObjectURL(blob);
      const img = el('img');
      img.onload = img.onerror = () => URL.revokeObjectURL(url);
      img.alt = (wx ? '个人微信' : selected.slot) + ' 登录二维码';
      img.src = url;
      holder.replaceChildren(img);
    } catch (error) {
      if (fresh()) holder.textContent = error.message;
      if (error.status === 401) ui.fail(error);
    }
  }
  if (!wx || selected.awaitingScan) {
    help.append(button('刷新二维码', refreshQr));
    refreshQr();
  } else if (selected.login?.canRetry || selected.login?.state === 'idle') {
    const retry = button(selected.login.canRetry ? '重试获取二维码' : '获取微信二维码', async () => {
      retry.disabled = true;
      message.textContent = '正在请求微信登录…';
      try { await api(path + '/login', {}); if (fresh()) await ui.reload(); }
      catch (error) { if (fresh()) message.textContent = error.message; if (error.status === 401) ui.fail(error); }
      finally { retry.disabled = false; }
    });
    help.append(retry);
  }
  ui.poll(wx ? 2500 : 8000, async () => {
    const updated = await api('bots');
    if (!fresh()) return;
    if (JSON.stringify(updated) !== JSON.stringify(bots)) await ui.reload();
    else if (!wx || selected.awaitingScan) await refreshQr();
  });
}

export function robots(ui) {
  const { bots, selected, run, view } = ui;
  const workspace = el('div', null, 'robot-workspace');
  const accounts = accountList(ui);
  view.append(workspace);
  if (!selected) {
    const empty = el('section', null, 'panel empty-state');
    empty.append(el('h2', '还没有机器人实例'), el('p', '选择 QQ 或微信并添加第一个实例，再用手机扫码登录。'));
    workspace.append(accounts, empty);
    return;
  }
  const panel = el('section', null, 'panel robot-detail');
  const title = selected.removing ? '删除实例' : selected.nickname || (selected.online ? '账号设置' : '扫码登录');
  const heading = el('h2', title);
  heading.tabIndex = -1;
  const identity = el('div', null, 'robot-identity');
  const state = el('small', status(selected), selected.online && selected.enabled && !selected.removing ? 'tag active' : 'tag');
  identity.append(el('span', selected.slot.toUpperCase(), 'mono'), heading, state);
  const footer = el('footer', null, 'robot-detail-footer');
  const traceLink = el('a', '查看此实例的请求追踪');
  traceLink.href = '#traces?' + new URLSearchParams({ slot: selected.slot });
  const links = el('div', null, 'robot-links');
  links.append(traceLink);
  footer.append(links, removeControl(ui));
  panel.append(identity);
  workspace.append(accounts, panel);
  const path = 'bots/' + selected.slot;
  const wx = selected.platform === 'wechat';
  if (selected.removing) {
    panel.append(el('p', '此实例已停止回复。请选择继续删除以完成清理。'), footer);
    ui.poll(8000, async () => {
      const updated = await api('bots');
      if (ui.fresh() && JSON.stringify(updated) !== JSON.stringify(bots)) await ui.reload();
    });
    return;
  }
  if (!selected.online) {
    scanPanel(ui, panel, path, wx);
  } else {
    const access = el('div', null, 'robot-access');
    access.append(el('p', (wx ? '微信 ' : 'QQ ') + selected.account + ' · 已登录'));
    const action = selected.enabled ? 'pause' : 'authorize';
    access.append(button(selected.enabled ? '暂停自动回复' : '授权此账号回复', () => run(async () => {
      await api(path + '/' + action, { account: selected.account });
      await ui.reload();
    }), selected.enabled ? 'secondary' : 'primary'));
    panel.append(access);
    const directoryLink = el('a', '管理回复名单');
    directoryLink.href = '#directory';
    links.prepend(directoryLink);
    ui.poll(10000, async () => {
      const updated = await api('bots');
      if (ui.fresh() && JSON.stringify(updated) !== JSON.stringify(bots)) await ui.reload();
    });
  }
  if (selected.bound.enabled && selected.bound.account !== selected.account) {
    panel.append(button('暂停原账号 ' + selected.bound.account + ' 的授权', () => run(async () => {
      await api(path + '/pause', { account: selected.bound.account });
      await ui.reload();
    })));
  }
  panel.append(footer);
}
