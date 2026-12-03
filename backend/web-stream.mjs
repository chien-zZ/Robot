// Only answer generation gets this adapter; audit verdicts and tool arguments are never body events.
import { answerLimit } from './web-answer.mjs';

export const safetyNotice = '此回答因安全限制已撤回。';

export function upstreamStream(response, path, turn) {
  if (!response.ok) return response;
  if (!response.headers.get('content-type')?.includes('text/event-stream')) throw Error('模型未提供流式回答。');
  response.json = async () => {
    let pending = '', text = '', stopped = false;
    const messages = new Set();
    const delta = value => {
      if (typeof value !== 'string') return;
      const part = value.slice(0, answerLimit - text.length);
      text += part;
      if (part && !turn.preparing) turn.delta(part);
    };
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      pending += chunk;
      let boundary;
      while ((boundary = /\r?\n\r?\n/.exec(pending))) {
        const frame = pending.slice(0, boundary.index);
        pending = pending.slice(boundary.index + boundary[0].length);
        const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
        if (!data) continue;
        if (data === '[DONE]' && stopped) return { choices: [{ message: { content: text } }] };
        const item = JSON.parse(data);
        if (path === '/responses') {
          if (item.type === 'response.output_item.added' && item.item.type === 'message' && item.item.phase !== 'commentary') {
            messages.add(item.output_index);
          }
          if (item.type === 'response.output_text.delta' && messages.has(item.output_index)) delta(item.delta);
          if (item.type === 'response.completed') {
            return { ...item.response, output: item.response.output.filter(part => part.phase !== 'commentary') };
          }
          if (item.type === 'response.refusal.delta' || item.response?.incomplete_details?.reason === 'content_filter') turn.block();
          if (['error', 'response.failed', 'response.incomplete'].includes(item.type)) throw Error('模型回答未完成');
        } else {
          const choice = item.choices?.find(value => (value.index ?? 0) === 0);
          if (choice?.finish_reason === 'content_filter' || choice?.delta?.refusal) turn.block();
          delta(choice?.delta?.content);
          if (choice?.finish_reason) stopped = choice.finish_reason === 'stop';
        }
      }
    }
    throw Error('模型回答未完成');
  };
  return response;
}
