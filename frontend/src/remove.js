import { api, button, element as el } from './ui.js';

export function removeControl(ui) {
  const { selected } = ui;
  const wrapper = el('div', null, 'remove-control');
  const dialog = el('dialog');
  dialog.setAttribute('aria-labelledby', 'remove-heading');
  const title = el('h2', '删除 ' + selected.slot.toUpperCase() + '？');
  title.id = 'remove-heading';
  const account = selected.account || selected.bound.account;
  const opener = button(selected.removing ? '继续删除实例' : '删除实例', () => {
    dialog.showModal();
    cancel.focus();
  });
  const cancel = button('取消', () => dialog.close());
  const confirm = button('确认删除', async () => {
    cancel.disabled = confirm.disabled = true;
    confirm.textContent = '正在删除…';
    error.textContent = '';
    try {
      await api('bots/' + selected.slot + '/delete', {
        confirmSlot: selected.slot, account: selected.account || '', binding: selected.bound.account,
      });
      dialog.close();
      if (ui.fresh()) await ui.reload();
    } catch (failure) {
      if (failure.status === 401) ui.fail(failure);
      else error.textContent = failure.message;
    } finally {
      cancel.disabled = confirm.disabled = false;
      confirm.textContent = '确认删除';
    }
  }, 'danger');
  const error = el('p');
  error.setAttribute('role', 'alert');
  dialog.oncancel = event => { if (confirm.disabled) event.preventDefault(); };
  const actions = el('div', null, 'actions');
  actions.append(cancel, confirm);
  dialog.append(title, el('p', account ? '关联 QQ：' + account : '此实例尚未绑定 QQ。'),
    el('p', '删除后将停止此实例的自动回复，并清除本机登录数据。账号的回复名单会保留，再次接入需要扫码授权。'), error, actions);
  wrapper.append(opener, dialog);
  return wrapper;
}
