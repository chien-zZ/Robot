const form = document.querySelector('#composer');
const question = document.querySelector('#question');
const mode = document.querySelector('#chat-mode');
const messages = document.querySelector('#messages');
const status = document.querySelector('#chat-status');
const error = document.querySelector('#chat-error');
const send = form.querySelector('button');

function append(speaker, text) {
  const turn = document.createElement('article');
  const label = document.createElement('h2');
  const content = document.createElement('p');
  label.textContent = speaker;
  content.textContent = text;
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
    append('回声', result.answer);
    question.value = '';
  } catch (failure) {
    error.textContent = failure instanceof TypeError || failure instanceof SyntaxError
      ? '连接失败。问题已保留，请重试。' : failure.message;
  } finally {
    send.disabled = mode.disabled = question.readOnly = false;
    status.textContent = '';
    question.focus();
  }
});
