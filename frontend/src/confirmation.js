import { button, element as el } from './ui.js';

export function confirmation(ui, id, confirmText, busyText) {
  const dialog = el('dialog', null, 'confirmation');
  const heading = el('h2');
  const details = el('div');
  heading.id = id + '-heading';
  details.id = id + '-details';
  dialog.setAttribute('aria-labelledby', heading.id);
  dialog.setAttribute('aria-describedby', details.id);
  const error = el('p');
  error.setAttribute('role', 'alert');
  const cancel = button('取消', () => dialog.close());
  let request;
  const confirm = button(confirmText, async () => {
    cancel.disabled = confirm.disabled = true;
    confirm.textContent = busyText;
    error.textContent = '';
    try {
      await request.submit();
      dialog.close();
      if (ui.fresh()) await request.done();
    } catch (failure) {
      if (failure.status === 401) {
        dialog.close();
        if (ui.fresh()) ui.fail(failure);
      } else error.textContent = failure.message;
    } finally {
      cancel.disabled = confirm.disabled = false;
      confirm.textContent = confirmText;
    }
  }, 'danger');
  dialog.oncancel = event => { if (confirm.disabled) event.preventDefault(); };
  const actions = el('div', null, 'actions');
  actions.append(cancel, confirm);
  dialog.append(heading, details, error, actions);
  function open(options) {
    request = options;
    heading.textContent = options.title;
    details.replaceChildren(...options.paragraphs.map(text => el('p', text)));
    error.textContent = '';
    dialog.showModal();
    cancel.focus();
  }
  return { dialog, open };
}
