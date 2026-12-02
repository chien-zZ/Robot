import { api, button, element as el } from './ui.js';
import { robots } from './robots.js';
import { directory } from './directory.js';
import { model } from './model.js';
import { traces } from './traces.js';

const $ = selector => document.querySelector(selector);
const pages = { robots: '机器人', directory: '回复名单', model: '模型设置', traces: '请求追踪' };
let selectedId, generation = 0, timer;
const filter = { kind: 'friends', term: '' };
function login(message = '') {
  generation++;
  clearTimeout(timer);
  $('#shell').hidden = true;
  $('#login').hidden = false;
  $('#login-error').textContent = message;
  $('#credentials input').focus();
}
function fail(error) {
  if (error.status === 401) return login();
  $('#notice').textContent = error.status === 403 ? '当前会话无权访问此页面。' : error.message;
  if (error.status !== 403) $('#notice').append(' ', button('重试', load));
}
async function load({ keepRobotList = false } = {}) {
  const [route, query] = location.hash.slice(1).split('?');
  const page = Object.hasOwn(pages, route) ? route : 'robots';
  const token = ++generation;
  clearTimeout(timer);
  const fresh = () => token === generation;
  $('#notice').textContent = '';
  const pageActions = $('#context-actions');
  pageActions.replaceChildren();
  const view = $('#view');
  const scrollTop = page === 'robots' ? view.querySelector('.account-rows')?.scrollTop : undefined;
  if (keepRobotList) {
    view.querySelector('.robot-detail')?.setAttribute('inert', '');
    view.setAttribute('aria-busy', 'true');
  } else {
    view.removeAttribute('aria-busy');
    view.textContent = '正在加载…';
  }
  try {
    const bots = page === 'traces' ? [] : await api('bots');
    if (!fresh()) return;
    $('#login').hidden = true;
    $('#shell').hidden = false;
    $('#title').textContent = pages[page];
    for (const link of document.querySelectorAll('nav a')) {
      if (link.hash === '#' + page) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
    const selected = bots.find(b => b.slot === selectedId) ?? bots[0];
    view.replaceChildren();
    if (!selected && page === 'directory') {
      const empty = el('section', null, 'panel empty-state');
      empty.append(
        el('h2', '还没有可用的机器人实例'),
        el('p', '添加 QQ 或微信实例并登录后可查看回复名单。'),
        button('管理机器人', () => { location.hash = 'robots'; }, 'primary'),
      );
      view.append(empty);
      return;
    }
    const ui = {
      selected, bots, view, pageActions, fresh, reload: load, fail,
      async select(id) {
        const keepRobotList = page === 'robots' && bots.some(bot => bot.slot === id);
        selectedId = id;
        filter.term = '';
        const loaded = await load({ keepRobotList });
        if (loaded && selectedId === id) view.querySelector('.robot-detail h2')?.focus();
      },
      async run(action) { try { await action(); } catch (error) { if (fresh()) fail(error); } },
      poll(ms, action) {
        const tick = async () => {
          if (!fresh()) return;
          try { await action(); } catch (error) { if (fresh()) fail(error); }
          if (fresh()) timer = setTimeout(tick, ms);
        };
        timer = setTimeout(tick, ms);
      },
    };
    if (page === 'robots') {
      robots(ui);
      const rows = view.querySelector('.account-rows');
      if (rows && scrollTop !== undefined) rows.scrollTop = scrollTop;
    }
    else if (page === 'directory') await directory(ui, filter);
    else if (page === 'model') await model(ui);
    else await traces(ui, new URLSearchParams(query));
    return fresh();
  } catch (error) {
    if (fresh()) {
      if ($('#shell').hidden && error.status !== 401) login(error.message);
      else { if (keepRobotList || view.textContent === '正在加载…') view.replaceChildren(); fail(error); }
    }
  } finally {
    if (keepRobotList && fresh()) view.removeAttribute('aria-busy');
  }
}
$('#credentials').onsubmit = async event => {
  event.preventDefault();
  const input = $('#credentials input');
  const submit = $('#credentials button');
  submit.disabled = true;
  try { await api('login', { password: input.value }); input.value = ''; await load(); }
  catch (error) { $('#login-error').textContent = error.message; }
  finally { submit.disabled = false; }
};
$('#logout').onclick = async () => { try { await api('logout', {}); login(); } catch (error) { fail(error); } };
$('#refresh').onclick = load;
window.onhashchange = load;
load();
