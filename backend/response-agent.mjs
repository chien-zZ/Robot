import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage } from '@langchain/core/messages';
import { createAgent, createMiddleware } from 'langchain';
import { DynamicStructuredTool } from '@langchain/core/tools';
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

export async function runResponseAgent({ messages, generate, runTool, signal }) {
  let terminal;
  let toolQueue = Promise.resolve();
  const model = new ResponseModel(async state => {
    const answer = await generate(state);
    if (typeof answer === 'string') return { content: answer };
    return { content: '', tool_calls: answer };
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
    wrapToolCall(request, handler) {
      // ToolNode schedules a batch concurrently. The existing tools share per-turn state.
      const execution = toolQueue.then(async () => {
        const { name, id } = request.toolCall;
        request.runtime.signal?.throwIfAborted();
        if (terminal === undefined) record('agent.wrap_tool_call', 'started', { tool: name });
        const tool = new DynamicStructuredTool({
          name,
          description: name,
          schema: { type: 'object' },
          func: async () => {
            if (terminal !== undefined) return '';
            const result = await runTool(id);
            if ('answer' in result) terminal = result.answer;
            return result.output ?? '';
          },
        });
        return handler({ ...request, tool });
      });
      toolQueue = execution;
      return execution;
    },
  });
  const agent = createAgent({ model, tools: [], middleware: [middleware], version: 'v1' });
  const result = await withRunTree(new RunTree({ name: 'Robot Agent', tracingEnabled: false }),
    () => agent.invoke({ messages }, { signal, recursionLimit: 24 }));
  return terminal ?? result.messages.at(-1).text;
}
