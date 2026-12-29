import { record } from './agent-trace.mjs';

export function localEffect(preference, reminder, previous, context) {
  if (preference || reminder || previous || context) return [preference, reminder || null, previous?.context, context];
  return null;
}

export function stageLocalWrite({ preference, reminder, assertWrite, reminders, window, slot, previous, context }) {
  if (!preference && !reminder && !previous && !context) return;
  return async db => {
    await assertWrite(db);
    const afterCommit = await preference?.(db);
    await reminder?.commit(db);
    await reminders.replaceContext(window, slot, previous, context, db);
    return () => {
      afterCommit?.();
      if (reminder) record('reminder', 'committed', { code: reminder.code });
    };
  };
}

export async function saveReply(reply, window, turn, { storage, memory }) {
  if (!turn) return;
  let afterCommit;
  const finalize = async db => {
    if (!turn.write) return;
    await turn.assertWrite(db);
    turn.markCommit();
  };
  if (turn.displayOnly) {
    await storage(async db => {
      await turn.beforeSave?.(db);
      afterCommit = await turn.write(db);
      if (turn.web?.authority) await turn.web.completeSaved?.(null, db, reply);
      await finalize(db);
    });
    afterCommit();
    await turn.afterSave?.();
    return;
  }
  const beforeWrite = turn.write ? async db => {
    await turn.web?.beforeWrite?.(db);
    afterCommit = await turn.write(db);
  } : turn.web?.beforeWrite;
  const row = await memory.remember(window, turn.question, reply, turn.sender, turn.selected, {
    knowledgeSources: turn.knowledgeSources,
    replaced: turn.web?.previous?.row, beforeSave: turn.beforeSave, beforeWrite,
    saved: async (saved, db) => {
      await turn.saved?.(saved, db);
      await turn.verifyTask?.(db);
      await finalize(db);
    },
    requestId: turn.web?.completeSaved ? turn.web.memory.id : undefined,
  });
  afterCommit?.();
  await turn.afterSave?.();
  if (turn.web) turn.web.memory.row = row;
}
