import MarkdownIt from 'markdown-it';

const form = document.querySelector('#composer');
const question = document.querySelector('#question');
const messages = document.querySelector('#messages');
const status = document.querySelector('#chat-status');
const error = document.querySelector('#chat-error');
const send = form.querySelector('button');
const markdown = new MarkdownIt({ html: false, breaks: true, linkify: true });
markdown.validateLink = url => /^https?:\/\//i.test(url);
markdown.renderer.rules.link_open = (tokens, index, options, env, renderer) => {
  tokens[index].attrSet('target', '_blank');
  tokens[index].attrSet('rel', 'noopener');
  return renderer.renderToken(tokens, index, options);
};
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

async function showReply(answer) {
  const chars = [...answer];
  if (window.matchMedia?.('(prefers-reduced-motion: no-preference)').matches && chars.length > 24) {
    append('回声', '', true);
    const preview = messages.lastElementChild;
    preview.setAttribute('aria-hidden', 'true');
    const content = preview.querySelector('.chat-answer');
    content.setAttribute('aria-hidden', 'true');
    const size = Math.max(12, Math.ceil(chars.length / 24));
    for (let index = 0; index < chars.length; index += size) {
      content.textContent += chars.slice(index, index + size).join('');
      messages.scrollTop = messages.scrollHeight;
      await new Promise(resolve => setTimeout(resolve, 24));
    }
    preview.remove();
  }
  append('回声', answer, true);
}

const shownReminders = new Set();
async function checkReminders() {
  try {
    const response = await fetch('/api/chat');
    if (!response.ok) return;
    const { reminders = [] } = await response.json();
    for (const reminder of reminders) {
      if (shownReminders.has(reminder.code)) continue;
      shownReminders.add(reminder.code);
      const following = messages.scrollHeight - messages.scrollTop - messages.clientHeight < 48;
      document.querySelector('#empty')?.remove();
      append('提醒', reminder.text, true);
      if (following) messages.scrollTop = messages.scrollHeight;
    }
  } catch {
    // The next poll also retrieves deliveries received while this page was disconnected.
  }
}

setInterval(checkReminders, 2000);

function resizeQuestion() {
  question.style.height = 'auto';
  if (question.scrollHeight > 0) question.style.height = Math.min(question.scrollHeight, 176) + 'px';
}
question.addEventListener('input', resizeQuestion);
question.addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    form.requestSubmit ? form.requestSubmit() : form.dispatchEvent(new Event('submit', { cancelable: true }));
  }
});

for (const chip of document.querySelectorAll('.suggestion-chip')) {
  chip.addEventListener('click', () => {
    if (send.disabled) return;
    question.value = chip.dataset.prompt || chip.textContent.trim();
    resizeQuestion();
    question.focus();
  });
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  const text = question.value.trim();
  if (!text || send.disabled) return;
  send.disabled = question.readOnly = true;
  error.textContent = '';
  status.textContent = '正在生成回答…';
  try {
    const response = await fetch('/api/chat', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: text }),
    });
    const result = await response.json();
    if (!response.ok) throw Error(result.message || '服务暂时不可用。问题已保留，请重试。');
    if (typeof result.answer !== 'string') throw Error('未收到回答。问题已保留，请重试。');
    document.querySelector('#empty')?.remove();
    append('你', text);
    question.value = '';
    question.style.height = '';
    status.textContent = '';
    await showReply(result.answer);
  } catch (failure) {
    error.textContent = failure instanceof TypeError || failure instanceof SyntaxError
      ? '连接失败。问题已保留，请重试。' : failure.message;
  } finally {
    send.disabled = question.readOnly = false;
    status.textContent = '';
    question.focus();
    if (!error.textContent) messages.lastElementChild?.scrollIntoView?.({ block: 'start' });
  }
});
