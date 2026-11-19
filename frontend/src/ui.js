export function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}

export function button(text, click, className = 'secondary') {
  const node = element('button', text, className);
  node.type = 'button';
  node.addEventListener('click', click);
  return node;
}

export async function api(path, body) {
  const options = body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  };
  const res = await fetch('/api/' + path, options);
  const data = await res.json();
  if (!res.ok) throw Object.assign(Error(data.message), { status: res.status });
  return data;
}

export function status(bot) {
  if (bot.removing) return '待完成删除';
  if (!bot.online) return bot.awaitingScan ? '待扫码' : '连接中断';
  return bot.enabled ? '回复已授权' : '待授权';
}

export function visibleRows(rows, term) {
  const needle = term.trim().toLocaleLowerCase();
  return rows.filter(r => [r.name, r.nickname, r.id].some(v => String(v || '').toLocaleLowerCase().includes(needle)));
}
