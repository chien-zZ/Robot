import { api, button, element as el, status } from './ui.js';
import { removeControl } from './remove.js';

function accountCards(ui) {
  const { bots, selected, select, run, view } = ui;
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
  }));
  platform.onchange = () => { add.textContent = addLabel(); };
  const actions = el('div', null, 'actions');
  actions.append(platform, add);
  bar.append(el('h2', '账号实例 · ' + bots.length), actions);
  view.append(bar);
  const cards = el('div', null, 'cards');
  view.append(cards);
  for (const bot of bots) {
    const card = button('', () => select(bot.slot), 'robot-card');
    card.setAttribute('aria-pressed', String(bot.slot === selected.slot));
    const label = el('div', null, 'card-heading');
    const wx = bot.platform === 'wechat';
    label.append(el('b', wx ? '微信' : 'QQ', 'avatar'), el('span', status(bot), bot.enabled ? 'tag active' : 'tag'));
    card.append(label, el('strong', bot.nickname || (wx ? '个人微信' : bot.slot.toUpperCase())));
    if (!wx || bot.account) card.append(el('small', bot.account || (bot.awaitingScan ? '等待手机 QQ 登录' : '等待连接恢复')));
    cards.append(card);
  }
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
    if (JSON.stringify(updated) !== JSON.stringify(bots)) await ui.reload();
    else if (!wx || selected.awaitingScan) await refreshQr();
  });
}

export function robots(ui) {
  const { bots, selected, run, view } = ui;
  accountCards(ui);
  if (!selected) {
    view.append(el('p', '还没有机器人实例。选择 QQ 或微信并添加后，即可扫码登录。'));
    return;
  }
  const panel = el('section', null, 'panel');
  const title = selected.removing ? '删除实例' : selected.nickname || (selected.online ? '账号设置' : '扫码登录');
  panel.append(el('span', selected.slot.toUpperCase(), 'mono'), el('h2', title));
  view.append(panel);
  const path = 'bots/' + selected.slot;
  const wx = selected.platform === 'wechat';
  panel.append(removeControl(ui));
  if (selected.removing) {
    panel.append(el('p', '此实例已停止回复。请选择继续删除以完成清理。'));
    ui.poll(8000, async () => {
      if (JSON.stringify(await api('bots')) !== JSON.stringify(bots)) await ui.reload();
    });
    return;
  }
  if (!selected.online) {
    scanPanel(ui, panel, path, wx);
  } else {
    panel.append(el('p', (wx ? '微信 ' : 'QQ ') + selected.account + ' · 已登录'));
    const operations = el('div', null, 'actions');
    const action = selected.enabled ? 'pause' : 'authorize';
    operations.append(button(selected.enabled ? '暂停自动回复' : '授权此账号回复', () => run(async () => {
      await api(path + '/' + action, { account: selected.account });
      await ui.reload();
    }), 'primary'), button('管理回复名单', () => { location.hash = 'directory'; }));
    panel.append(operations);
    ui.poll(10000, async () => {
      if (JSON.stringify(await api('bots')) !== JSON.stringify(bots)) await ui.reload();
    });
  }
  if (selected.bound.enabled && selected.bound.account !== selected.account) {
    panel.append(button('暂停原账号 ' + selected.bound.account + ' 的授权', () => run(async () => {
      await api(path + '/pause', { account: selected.bound.account });
      await ui.reload();
    })));
  }
}
