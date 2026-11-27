import MarkdownIt from 'markdown-it';

const markdown = new MarkdownIt({ html: false });
const rules = {
  plain: '最终回答将作为微信或 QQ 文本消息发送。请用纯文本和短段落，列表用 1、2、3 或项目符号，直接写出网址。避免 Markdown 和 HTML 格式标记，保留必要的代码内容和来源编号。',
  markdown: '最终回答将在网页上显示。需要结构时可用 Markdown 标题、列表、链接和代码块。使用 Markdown 或普通文本，保留来源编号。',
};

export function replyFormatRule(format) {
  return Object.hasOwn(rules, format) ? rules[format] : undefined;
}

function inlineText(tokens) {
  let text = '';
  let link;
  for (const token of tokens) {
    switch (token.type) {
      case 'text':
      case 'code_inline': text += token.content; break;
      case 'hardbreak':
      case 'softbreak': text += '\n'; break;
      case 'link_open': link = { url: token.attrGet('href'), start: text.length }; break;
      case 'link_close': {
        const label = text.slice(link.start);
        if (/^https?:\/\//i.test(link.url) && label !== link.url) text += label ? `（${link.url}）` : link.url;
        break;
      }
      case 'image': text += inlineText(token.children); break;
    }
  }
  return text;
}

export function plainReply(text) {
  let result = '';
  const lists = [];
  for (const token of markdown.parse(text, {})) {
    switch (token.type) {
      case 'inline': result += inlineText(token.children); break;
      case 'paragraph_close': result += token.hidden ? '' : '\n\n'; break;
      case 'heading_close': result += '\n\n'; break;
      case 'hr': result += '——\n\n'; break;
      case 'fence':
      case 'code_block': result += token.content + '\n'; break;
      case 'bullet_list_open':
      case 'ordered_list_open':
        if (result && !result.endsWith('\n')) result += '\n';
        lists.push(token.type === 'bullet_list_open' ? null : Number(token.attrGet('start') ?? 1));
        break;
      case 'list_item_open': {
        const index = lists.length - 1;
        result += '  '.repeat(index) + (lists[index] === null ? '• ' : `${lists[index]++}、`);
        break;
      }
      case 'list_item_close':
        if (!result.endsWith('\n')) result += '\n';
        break;
      case 'bullet_list_close':
      case 'ordered_list_close':
        lists.pop();
        if (!lists.length && !result.endsWith('\n\n')) result += '\n';
        break;
      case 'th_open':
      case 'td_open':
        if (!result.endsWith('\n') && result) result += ' ｜ ';
        break;
      case 'tr_close':
      case 'table_close': result += '\n'; break;
    }
  }
  return result.replace(/\n+$/u, '') || text;
}
