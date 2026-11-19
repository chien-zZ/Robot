import { api, button, element as el, status } from './ui.js';
import { removeControl } from './remove.js';

function accountCards(ui) {
  const { bots, selected, select, run, view } = ui;
  const bar = el('div', null, 'section-label');
  const add = button('添加 QQ 实例', () => run(async () => {
    add.disabled = true;
    add.textContent = '正在启动…';
    try { const result = await api('bots/add', {}); select(result.slot); }
    finally { add.disabled = false; add.textContent = '添加 QQ 实例'; }
  }));
  bar.append(el('h2', '账号实例 · ' + bots.length), add);
  view.append(bar);
  const cards = el('div', null, 'cards');
  view.append(cards);
  for (const bot of bots) {
    const card = button('', () => select(bot.slot), 'robot-card');
    card.setAttribute('aria-pressed', String(bot.slot === selected.slot));
    const label = el('div', null, 'card-heading');
    label.append(el('b', 'QQ', 'avatar'), el('span', status(bot), bot.enabled ? 'tag active' : 'tag'));
    card.append(label, el('strong', bot.nickname || bot.slot.toUpperCase()),
      el('small', bot.account || (bot.awaitingScan ? '等待手机 QQ 登录' : '等待连接恢复')));
    cards.append(card);
  }
}

export function robots(ui) {
  const { bots, selected, run, view, fresh } = ui;
  accountCards(ui);
  if (!selected) {
    view.append(el('p', '暂无 QQ 实例。添加实例后即可扫码登录。'));
    return;
  }
  const panel = el('section', null, 'panel');
  panel.append(el('span', selected.slot.toUpperCase(), 'mono'), el('h2', selected.removing ? '删除实例' : selected.nickname || '扫码登录'));
  view.append(panel);
  const path = 'bots/' + selected.slot;
  panel.append(removeControl(ui));
  if (selected.removing) {
    panel.append(el('p', '此实例已停止连接。请继续删除以清理剩余数据。'));
    ui.poll(8000, async () => {
      if (JSON.stringify(await api('bots')) !== JSON.stringify(bots)) await ui.reload();
    });
    return;
  }
  if (!selected.online) {
    const holder = el('div', '正在获取登录二维码…', 'qr');
    const help = el('div');
    help.append(el('h3', '使用手机 QQ 扫码'), el('p', '请选择要绑定此实例的账号，扫码后在手机上确认登录。'));
    const block = el('div', null, 'scan');
    block.append(holder, help);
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
        img.alt = selected.slot + ' 的 QQ 登录二维码';
        img.src = url;
        holder.replaceChildren(img);
      } catch (error) {
        if (fresh()) holder.textContent = error.message;
        if (error.status === 401) ui.fail(error);
      }
    }
    help.append(button('刷新二维码', refreshQr));
    refreshQr();
    ui.poll(8000, async () => {
      const updated = await api('bots');
      if (JSON.stringify(updated) !== JSON.stringify(bots)) await ui.reload();
      else await refreshQr();
    });
  } else {
    panel.append(el('p', 'QQ ' + selected.account + ' · 已登录'));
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
