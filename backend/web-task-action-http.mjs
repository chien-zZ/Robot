import { externalNamePattern } from './mcp-tool-name.mjs';
import { currentAction, storeReconciliation } from './mcp-actions.mjs';
import { problem } from './http-errors.mjs';
import { withTransaction } from './storage-query.mjs';
import { interviewReplySettings } from './temporary-access-state.mjs';
import { lockWebAccount } from './web-requests.mjs';
import { admissionCheck } from './web-intent-context.mjs';
import { isUuid } from './web-threads.mjs';
import { readTaskAttempts } from './web-task-attempts.mjs';
import { acceptWebAction, actionStatus, publicWebAction, readWebAction, staleAction, verifyWebAction } from './web-task-actions.mjs';

function decisionInput(input) {
  const { actionId, expectedVersion, eventId, decision } = input ?? {};
  if (Object.keys(input ?? {}).length !== 4 || !isUuid(actionId) || !isUuid(eventId) ||
      !Number.isSafeInteger(expectedVersion) || expectedVersion < 1 || !['approve', 'decline'].includes(decision)) {
    throw problem(422, '操作确认参数无效。');
  }
  return { actionId: actionId.toLowerCase(), expectedVersion, eventId: eventId.toLowerCase(), decision };
}

async function prepareAction(store, actor, id, input) {
  if (!store.mcp?.reconcile && !store.mcp?.renewAction) return;
  const row = await readWebAction(store.pool, actor.id, id);
  if (!row || actionStatus(row) !== 'pending') return row;
  if (input && (row.proposal.id !== input.actionId || row.proposal.version !== input.expectedVersion)) throw staleAction();
  await store.mcp.renewAction?.(actor, row.proposal);
  return row;
}

async function receiptProof(store, actor, current) {
  if (!current || actionStatus(current) !== 'reconciliation' || !externalNamePattern.test(current.proposal.tool)) return;
  const { agentPolicy } = await store.model();
  return store.mcp.reconcile(actor, current.proposal, agentPolicy).catch(() => undefined);
}

export function webActionRoutes(store, requests, withAdmission, respond, modelSettings) {
  const { pool } = store;
  const resolve = name => {
    const adapter = store.localToolRegistrations?.find(item => item.definition.name === name);
    return adapter && { resolveAction: adapter.authorization?.resolve, taskRevision: adapter.taskRevision };
  };
  const transaction = (account, work) => withTransaction(pool, async db => {
    await lockWebAccount(db, account);
    return work(db);
  });
  const verify = (viewer, credentialVersion) => async (db, proposal) => {
    const actor = { id: proposal.accountId, version: credentialVersion, viewer };
    const adapter = externalNamePattern.test(proposal.tool) ? await currentAction(db, actor, proposal) : resolve(proposal.tool);
    await verifyWebAction(db, proposal, credentialVersion, adapter);
    const client = viewer.temporary ? store.knowledge?.interview?.(proposal.accountId) : store.knowledge;
    for (const { receipt } of await readTaskAttempts(db, proposal.taskId)) {
      const evidence = receipt?.evidence;
      if (!evidence?.sources?.length) continue;
      const references = evidence.sources.map(item => item.reference);
      if (await client?.validateEvidence?.(references, evidence.question, AbortSignal.timeout(5000)) !== true) throw staleAction();
    }
    viewer.assertLive();
  };
  return {
    async action(account, id, viewer, credentialVersion) {
      await requests.get(account, id);
      const actor = { id: account, version: credentialVersion, viewer };
      const current = await prepareAction(store, actor, id);
      const proof = await receiptProof(store, actor, current);
      return transaction(account, async db => {
        viewer.assertLive();
        const row = await readWebAction(db, account, id);
        if (!row) return { action: null };
        let status = actionStatus(row);
        if (proof && current.proposal.id === row.proposal.id && status === 'reconciliation') {
          if (await storeReconciliation(db, actor, row, proof)) status = 'completed';
        }
        if (status === 'pending') {
          try { await verify(viewer, credentialVersion)(db, row.proposal); }
          catch (error) {
            if (error.details?.code !== 'WEB_ACTION_STALE') throw error;
            status = 'stale';
          }
        }
        viewer.assertLive();
        return { action: publicWebAction(row.proposal, status, row.decision) };
      });
    },
    async decideAction(account, id, data, req, res, viewer, credentialVersion) {
      const input = decisionInput(data);
      const check = admissionCheck(req, res, viewer, account, credentialVersion);
      const original = await requests.get(account, id);
      await prepareAction(store, { id: account, version: credentialVersion, viewer }, id, input);
      const decide = async db => {
        await check(db);
        return acceptWebAction(db, account, id, input, verify(viewer, credentialVersion));
      };
      if (input.decision === 'decline') return transaction(account, decide);
      const settings = interviewReplySettings(await modelSettings(store), viewer, account);
      const { request, accepted } = await withAdmission(account, req, { ...settings, intentAuth: { viewer, credentialVersion } },
        guard => requests.admit(account, {
          requestId: input.eventId, threadId: original.threadId, question: '已确认本次操作。',
        }, guard, decide));
      if (!accepted) throw staleAction();
      return respond(account, request, req, res, viewer, false);
    },
    cancelAction(account, id) {
      return transaction(account, async db => {
        const row = await readWebAction(db, account, id);
        if (!row) return;
        if (actionStatus(row) === 'pending') {
          await db.query("UPDATE web_tasks SET state='cancelled',version=version+1 WHERE id=$1", [row.proposal.taskId]);
        }
        if (row.decision?.value === 'approve' && row.owner === row.decision.eventId && row.live) return row.owner;
      });
    },
  };
}
