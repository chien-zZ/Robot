const markdown = '最终回答将在网页上显示。需要结构时可用 Markdown 标题、列表、链接和代码块。使用 Markdown 或普通文本，保留来源编号。';

export function replyFormatRule(format) {
  return format === 'markdown' ? markdown : undefined;
}
