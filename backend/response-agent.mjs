import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, ToolMessage } from '@langchain/core/messages';
import { createAgent, createMiddleware } from 'langchain';
import { RunTree } from 'langsmith';
import { withRunTree } from 'langsmith/traceable';
import { record } from './agent-trace.mjs';

// LangGraph can start nested run trees from the process defaults. Robot uses its local trace store.
for (const key of ['LANGSMITH_TRACING', 'LANGSMITH_TRACING_V2', 'LANGCHAIN_TRACING', 'LANGCHAIN_TRACING_V2']) {
  if (process.env[key] !== undefined) process.env[key] = 'false';
}

class ResponseModel extends BaseChatModel {
  constructor(generate) {
    super({ maxRetries: 0 });
    this.generateResponse = generate;
  }

  _llmType() { return 'robot-response'; }

  bindTools() { return this; }

  async _generate(messages) {
    const message = new AIMessage(await this.generateResponse(messages));
    return { generations: [{ message, text: message.text }] };
  }
}

export async function runResponseAgent({ messages, generate, signal, toolBatches = 0 }) {
  let terminal;
  let toolQueue = Promise.resolve();
  let admitted = new Map();
  const model = new ResponseModel(async state => {
    const answer = await generate(state);
    if (typeof answer === 'string') return { content: answer };
    admitted = new Map(answer.map(call => [call.id, call]));
    // Arguments and handlers stay outside the graph. The registry validates each call once.
    const toolCalls = answer.map(({ name, id }) => ({ name, id, args: {} }));
    return { content: '', tool_calls: toolCalls };
  });
  const middleware = createMiddleware({
    name: 'RobotAgentLifecycle',
    beforeModel: {
      canJumpTo: ['end'],
      hook(state) {
        if (terminal !== undefined) return { jumpTo: 'end' };
        record('agent.before_model', 'ready', { messageCount: state.messages.length });
      },
    },
    wrapToolCall(request) {
      // ToolNode schedules a batch concurrently. The existing tools share per-turn state.
      const execution = toolQueue.then(async () => {
        const { name, id } = request.toolCall;
        const callSignal = request.runtime.signal ?? signal;
        callSignal?.throwIfAborted();
        const call = admitted.get(id);
        if (!call || call.name !== name) throw Error('Agent tool call was not admitted');
        admitted.delete(id);
        let content = '';
        if (terminal === undefined) {
          record('agent.wrap_tool_call', 'started', { tool: name });
          const result = await call.execute();
          callSignal?.throwIfAborted();
          if ('answer' in result) terminal = result.answer;
          content = result.output ?? '';
        }
        return new ToolMessage({ name, tool_call_id: id, content });
      });
      toolQueue = execution;
      return execution;
    },
  });
  const agent = createAgent({ model, tools: [], middleware: [middleware], version: 'v1' });
  const result = await withRunTree(new RunTree({ name: 'Robot Agent', tracingEnabled: false }),
    // A batch traverses beforeModel, model, and tools before the next generation.
    () => agent.invoke({ messages }, { signal, recursionLimit: 3 * toolBatches + 12 }));
  return terminal ?? result.messages.at(-1).text;
}
