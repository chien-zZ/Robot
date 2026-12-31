import { reviewSession } from './review-session.mjs';
import { problem } from './http-errors.mjs';
import { suppressTraceBodies } from './agent-trace.mjs';
import { knowledgeQuestion, KnowledgeRejected } from './knowledge-answer.mjs';
import { createModelTurn, replyRules } from './reply.mjs';
import { auditReply, reviewReply } from './reply-review.mjs';
import { replyFallback } from './search-review.mjs';
import { ordinaryWebCalendar } from './web-answer.mjs';
import { vetoWebReply } from './web-stream.mjs';
import { assertLegacyWebAccess } from './web-intent-context.mjs';
import { legacyThread } from './web-threads.mjs';

export async function legacyAnswer(store, channel, id, thread, settings, content, context, credentialVersion) {
  if (!channel) return standaloneWebAnswer(store, settings, content, { ...context, id, thread });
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

export async function standaloneWebAnswer(store, settings, question, { session, previous, messageId, turn, signal, viewer, id, thread }) {
  const { mode } = settings;
  const retained = session.history.filter(entry => entry.id !== previous?.id);
  const history = retained.filter(item => item.mode === mode).flatMap(item => item.messages);
  const knowledge = knowledgeQuestion(mode, question) !== undefined;
  const calendar = knowledge ? undefined : ordinaryWebCalendar(question);
  const modelTurn = createModelTurn(signal, settings.agentPolicy);
  const { signal: modelSignal, budget, modelSession } = modelTurn;
  const outputFormat = 'markdown';
  suppressTraceBodies();
  const independentReview = reviewSession({ platform: 'web', id: messageId, sender: id ?? messageId }, thread ?? messageId, budget, settings);
  const assertAccess = () => viewer?.assertLive();
  const evidence = { localEvidence: [], localFailures: [], sources: [] };
  let answer;
  try {
    answer = await store.answer(settings, question, history, undefined, {
      includeKnowledge: true, outputFormat, independentReview, assertAccess,
      turn: turn && { ...turn, delta: undefined, correct: undefined }, signal: modelSignal, calendar, modelSession, webReply: true,
      generationBudget: budget,
      onSources: sources => { evidence.sources = sources; },
      onLocalResult: (result, subjects, args) => {
        if (result.ok) evidence.localEvidence.push({ ...result, subjects, args });
        else evidence.localFailures.push({ tool: result.tool, code: result.error.code, subjects, args });
      },
    });
  } catch (error) {
    if (error instanceof KnowledgeRejected) return { answer: error.message };
    throw error;
  }
  if (!knowledge) {
    const complete = (data, rules, purpose) => store.answer(settings, data, [], rules, {
      purpose, assertAccess, signal: modelSignal, modelSession, generationBudget: budget, webReply: true,
    });
    const approved = await auditReply(reviewReply, {
      ...evidence, turn, independentReview, question, history, draft: answer, rules: replyRules(settings, outputFormat), calendar, complete, webReply: true,
    }, modelSignal);
    const notice = independentReview.rejectedRepairNotice;
    if (notice) {
      viewer?.assertLive();
      throw problem(422, notice);
    }
    if (approved?.fallback === 'evidence') return { answer: replyFallback.evidence };
    if (approved?.fallback === 'date') return { answer: replyFallback.date };
    if (approved?.fallback === 'policy') vetoWebReply(turn);
    if (!approved?.text) throw Error('审核服务暂时不可用');
    answer = approved.text;
    independentReview.seal(answer);
  }
  independentReview.verify(answer);
  modelSignal.throwIfAborted();
  viewer?.assertLive();
  const messages = [{ role: 'user', content: question }];
  if (!knowledge) messages.push({ role: 'assistant', content: answer });
  retained.push({ id: messageId, mode, messages });
  session.history = retained.slice(-6);
  return { answer };
}
