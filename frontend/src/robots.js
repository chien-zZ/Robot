import { api, button, element as el, status } from './ui.js';
import { removeControl } from './remove.js';

function buildPlatformChoices(hasWechat) {
  const group = el('fieldset', null, 'platform-choices');
  group.append(el('legend', '选择平台', 'sr-only'));
  const options = [
    { value: 'qq', title: 'QQ', hint: '支持创建多个 QQ 机器人实例', disabled: false },
    { value: 'wechat', title: '微信', hint: hasWechat ? '已有微信实例，暂不可重复创建' : '支持 1 个个人微信实例', disabled: hasWechat },
  ];
  const radios = [];
  for (const item of options) {
    const choice = el('label', null, 'platform-choice');
    const radio = el('input');
    radio.type = 'radio';
    radio.name = 'platform';
    radio.value = item.value;
    radio.checked = item.value === 'qq';
    radio.disabled = item.disabled;
    const copy = el('span', null, 'platform-choice-copy');
    copy.append(el('strong', item.title), el('small', item.hint));
    choice.append(radio, copy);
    group.append(choice);
    radios.push(radio);
  }
  return { group, radios };
}

function addInstanceDialog(ui) {
  const { bots, select } = ui;
  const hasWechat = bots.some(bot => bot.platform === 'wechat');
  const dialog = el('dialog', null, 'confirmation add-instance-dialog');
  const panel = el('form', null, 'add-instance-form');
  const heading = el('h2', '添加机器人实例');
  heading.id = 'add-instance-heading';
  const desc = el('p', '选择要创建的实例平台，创建后使用对应手机端扫码登录。', 'add-instance-desc');
  desc.id = 'add-instance-desc';
  dialog.setAttribute('aria-labelledby', heading.id);
  dialog.setAttribute('aria-describedby', desc.id);

  const { group, radios } = buildPlatformChoices(hasWechat);
  const error = el('p');
  error.setAttribute('role', 'alert');
  const cancel = button('取消', () => dialog.close());
  const confirm = el('button', '确认', 'primary');
  confirm.type = 'submit';
  const actions = el('div', null, 'actions');
  actions.append(cancel, confirm);
  panel.append(heading, desc, group, error, actions);
  dialog.append(panel);

  let busy = false;
  let handled = false;
  let trigger = null;
  const setDisabled = locked => {
    cancel.disabled = confirm.disabled = locked;
    radios[0].disabled = locked;
    radios[1].disabled = locked || hasWechat;
  };
  dialog.addEventListener('click', event => { if (!busy && event.target === dialog) dialog.close(); });
  dialog.oncancel = event => { if (busy) event.preventDefault(); };
  dialog.addEventListener('close', () => { if (!handled && trigger?.isConnected) trigger.focus(); });
  panel.onsubmit = async event => {
    event.preventDefault();
    if (busy) return;
    const platform = radios.find(radio => radio.checked)?.value || 'qq';
    busy = true;
    setDisabled(true);
    confirm.textContent = '正在创建…';
    error.textContent = '';
    try {
      const result = await api('bots/add', { platform });
      handled = true;
      dialog.close();
      if (ui.fresh()) await select(result.slot);
    } catch (failure) {
      if (failure.status === 401) {
        handled = true;
        dialog.close();
        if (ui.fresh()) ui.fail(failure);
      } else error.textContent = failure.message;
    } finally {
      busy = false;
      setDisabled(false);
      confirm.textContent = '确认';
    }
  };
  return {
    dialog,
    open(opener) {
      trigger = opener ?? trigger;
      handled = false;
      radios[0].checked = true;
      radios[1].checked = false;
      setDisabled(false);
      error.textContent = '';
      dialog.showModal();
      radios[0].focus();
    },
  };
}

function accountList(ui) {
  const { bots, selected, select } = ui;
  const list = el('section', null, 'account-list');
  list.setAttribute('aria-labelledby', 'account-list-title');
  const bar = el('div', null, 'section-label');
  const addDialog = addInstanceDialog(ui);
  const add = button('添加', () => addDialog.open(add), 'primary');
  add.setAttribute('aria-label', '添加实例');
  const title = el('h2', '账号实例 · ' + bots.length);
  title.id = 'account-list-title';
  bar.append(title, add);
  list.append(bar, addDialog.dialog);
  if (!bots.length) {
    list.append(el('p', '当前尚无受管实例，请点击右上方“添加”创建。', 'robot-empty-hint'));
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
    empty.append(el('h2', '还没有机器人实例'), el('p', '点击“添加”选择 QQ 或微信创建第一个实例，再用手机扫码登录。'));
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
