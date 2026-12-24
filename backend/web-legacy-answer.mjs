import { knowledgeQuestion, KnowledgeRejected } from './knowledge-answer.mjs';
import { createModelTurn, replyRules } from './reply.mjs';
import { auditReply, reviewReply } from './reply-review.mjs';
import { replyFallback } from './search-review.mjs';
import { ordinaryWebCalendar } from './web-answer.mjs';
import { vetoWebReply } from './web-stream.mjs';
import { assertLegacyWebAccess } from './web-intent-context.mjs';
import { legacyThread } from './web-threads.mjs';

export async function legacyAnswer(store, channel, id, thread, settings, content, context, credentialVersion) {
  if (!channel) return standaloneWebAnswer(store, settings, content, context);
  let verify;
  const { viewer, messageId, turn, signal } = context;
  const assertWrite = async db => {
    signal.throwIfAborted();
    viewer?.assertLive();
    await assertLegacyWebAccess(store.pool, { accountId: id, credentialVersion, requestId: messageId,
      threadId: thread === legacyThread ? null : thread }, db);
    viewer?.assertLive();
    signal.throwIfAborted();
  };
  const access = { viewer, credentialVersion, signal, assertWrite, delivery: assert => { verify = assert; } };
  const answer = await channel.answer(id, messageId, content, settings, turn, thread, access);
  await verify?.();
  return { answer };
}

export async function standaloneWebAnswer(store, settings, question, { session, previous, messageId, turn, signal, viewer }) {
  const { mode } = settings;
  const retained = session.history.filter(entry => entry.id !== previous?.id);
  const history = retained.filter(item => item.mode === mode).flatMap(item => item.messages);
  const knowledge = knowledgeQuestion(mode, question) !== undefined;
  const calendar = knowledge ? undefined : ordinaryWebCalendar(question);
  const modelTurn = createModelTurn(signal, settings.agentPolicy);
  const { signal: modelSignal, budget, modelSession } = modelTurn;
  const outputFormat = 'markdown';
  let answer;
  try {
    answer = await store.answer(settings, question, history, undefined, {
      includeKnowledge: true, outputFormat, turn, signal: modelSignal, calendar, modelSession, webReply: true,
      generationBudget: budget,
    });
  } catch (error) {
    if (error instanceof KnowledgeRejected) return { answer: error.message };
    throw error;
  }
  if (!knowledge) {
    const complete = (data, rules, purpose) => store.answer(settings, data, [], rules, {
      purpose, signal: modelSignal, modelSession, generationBudget: budget, webReply: true,
    });
    const approved = await auditReply(reviewReply, {
      turn, question, history, draft: answer, rules: replyRules(settings, outputFormat), calendar, complete, webReply: true,
    }, modelSignal);
    if (approved?.fallback === 'date') return { answer: replyFallback.date };
    if (approved?.fallback === 'policy') vetoWebReply(turn);
    if (!approved?.text) throw Error('审核服务暂时不可用');
    answer = approved.text;
  }
  modelSignal.throwIfAborted();
  viewer?.assertLive();
  retained.push({ id: messageId, mode, messages: [{ role: 'user', content: question }, { role: 'assistant', content: answer }] });
  session.history = retained.slice(-6);
  return { answer };
}
