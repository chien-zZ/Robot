import MarkdownIt from 'markdown-it';

const form = document.querySelector('#composer');
const question = document.querySelector('#question');
const mode = document.querySelector('#chat-mode');
const messages = document.querySelector('#messages');
const status = document.querySelector('#chat-status');
const error = document.querySelector('#chat-error');
const send = form.querySelector('button');
const markdown = new MarkdownIt({ html: false, breaks: true, linkify: true });
markdown.validateLink = url => /^https?:\/\//i.test(url);
markdown.renderer.rules.image = (tokens, index, options, env, renderer) =>
  markdown.utils.escapeHtml(renderer.renderInlineAsText(tokens[index].children, options, env));
for (const rule of ['heading_open', 'heading_close']) {
  markdown.renderer.rules[rule] = (tokens, index, options, env, renderer) => {
    const token = tokens[index];
    token.tag = 'h' + Math.min(6, Number(token.tag.slice(1)) + 2);
    return renderer.renderToken(tokens, index, options);
  };
}

function append(speaker, text, assistant = false) {
  const turn = document.createElement('article');
  const label = document.createElement('h2');
  const content = document.createElement(assistant ? 'div' : 'p');
  label.textContent = speaker;
  if (assistant) {
    content.className = 'chat-answer';
    content.innerHTML = markdown.render(text);
    for (const block of content.querySelectorAll('pre, table')) {
      const scroll = document.createElement('div');
      scroll.className = 'chat-answer-scroll';
      scroll.tabIndex = 0;
      scroll.setAttribute('role', 'region');
      scroll.setAttribute('aria-label', block.tagName === 'PRE' ? '代码块' : '表格');
      block.replaceWith(scroll);
      scroll.append(block);
    }
  } else {
    content.textContent = text;
  }
  turn.append(label, content);
  messages.append(turn);
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  const text = question.value.trim();
  if (!text || send.disabled) return;
  send.disabled = mode.disabled = question.readOnly = true;
  error.textContent = '';
  status.textContent = '正在生成回答…';
  try {
    const response = await fetch('/api/chat', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: text, mode: mode.value }),
    });
    const result = await response.json();
    if (!response.ok) throw Error(result.message || '服务暂时不可用。问题已保留，请重试。');
    if (typeof result.answer !== 'string') throw Error('未收到回答。问题已保留，请重试。');
    document.querySelector('#empty')?.remove();
    append('你', text);
    append('回声', result.answer, true);
    question.value = '';
  } catch (failure) {
    error.textContent = failure instanceof TypeError || failure instanceof SyntaxError
      ? '连接失败。问题已保留，请重试。' : failure.message;
  } finally {
    send.disabled = mode.disabled = question.readOnly = false;
    status.textContent = '';
    question.focus();
    if (!error.textContent) messages.lastElementChild?.scrollIntoView?.({ block: 'start' });
  }
});
