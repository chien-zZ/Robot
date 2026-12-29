import { projectKnowledgeHistory } from './knowledge-history.mjs';
import { rows, withTransaction } from './storage-query.mjs';
import { travelDraftMode } from './travel-demo.mjs';
import { publicProgress } from './web-progress.mjs';
import { expiredTaskRequest, pausedTaskMessage } from './web-task-state.mjs';

const continuationInProgress = `r.travel_request_id IS NOT NULL AND r.display_reply IS NULL AND r.error IS NULL`;
const taskInterrupted = `r.status='running' AND ${expiredTaskRequest}`;
export const requestStatus = `CASE WHEN ${taskInterrupted} THEN 'interrupted' WHEN ${continuationInProgress} THEN coalesce((
    SELECT source.status FROM web_requests source WHERE source.account_id=r.account_id AND source.id=r.travel_request_id
  ),r.status) ELSE r.status END`;
export const requestFields = `r.id, r.thread_id AS "threadId", r.question, r.mode, ${requestStatus} AS status,
    r.travel_request_id AS "travelRequestId",
    r.intent_attempts IS NOT NULL AS "naturalMode",
    EXISTS (SELECT 1 FROM web_task_events e WHERE e.account_id=r.account_id AND e.request_id=r.id
      AND e.payload ? 'proposal') AS "actionAvailable",
    r.created_at AS "createdAt", r.updated_at AS "updatedAt"`;

// Migration 0025 marks a shadow display_reply with '{}'. Only a retained turn can supply that answer.
export const requestOutcome = `CASE WHEN ${taskInterrupted} THEN CASE WHEN EXISTS (
    SELECT 1 FROM web_task_events e WHERE e.account_id=r.account_id AND e.request_id=r.id AND e.payload->>'action'='approve'
  ) THEN '操作处理已中断，请查看原操作状态。' ELSE '${pausedTaskMessage}' END WHEN ${continuationInProgress} THEN (
    SELECT source.error FROM web_requests source WHERE source.account_id=r.account_id AND source.id=r.travel_request_id
  ) ELSE r.error END AS error,
  CASE WHEN t.turn IS NOT NULL THEN t.reply WHEN r.display_sources IS DISTINCT FROM '{}'::text[] THEN r.display_reply END AS answer,
  CASE WHEN t.turn IS NULL THEN r.display_sources ELSE t.knowledge_sources END AS knowledge_sources`;

export const outcomeFrom = `web_requests r LEFT JOIN conversation_turns t ON t.window_key=$1 AND t.web_request_id=r.id`;

export const isTravelRequest = request => request.mode === travelDraftMode || Boolean(request.travelRequestId);
export const taskLinkedField = `EXISTS (SELECT 1 FROM web_task_events e
  WHERE e.account_id=r.account_id AND e.request_id=r.id) AS "taskLinked"`;

export function publicWebRequest({ travelRequestId, attempt, naturalMode, progress, taskLinked, actionAvailable, ...request }, travelDemo) {
  if (actionAvailable) request.actionAvailable = true;
  if (taskLinked) request.retryable = false;
  if (!isTravelRequest({ ...request, travelRequestId }) && Array.isArray(progress)) {
    request.progress = publicProgress(attempt, progress, request.status);
  }
  if (travelDemo) return travelRequestId ? { ...request, travelRequestId } : request;
  if (!isTravelRequest({ ...request, travelRequestId })) return request;
  return { ...request, mode: request.mode === travelDraftMode ? null : request.mode, retryable: false };
}

export function webHistory(pool, windowFor, travelDemo) {
  return {
    read(account, thread) {
      return withTransaction(pool, async db => {
        await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
        const window = windowFor(account, thread);
        const turns = await rows(db, `SELECT turn AS seq,question,reply,knowledge_sources FROM conversation_turns
          WHERE window_key=$1 AND web_request_id IS NULL ORDER BY turn DESC LIMIT 256`, [window]);
        const requests = await rows(db, `SELECT ${requestFields}, ${requestOutcome}, r.seq, r.attempt, r.progress, ${taskLinkedField} FROM ${outcomeFrom}
          WHERE r.account_id=$2 AND r.thread_id=$3 ORDER BY r.seq`, [window, account, thread]);
        await projectKnowledgeHistory(db, window, [...turns, ...requests]);
        const entries = [];
        const history = turns.reverse().map(({ seq, ...turn }, index) => {
          entries.push({ seq, entry: { kind: 'history', index } });
          return turn;
        });
        const saved = requests.map(({ seq, ...request }) => {
          entries.push({ seq, entry: { kind: 'request', id: request.id } });
          return publicWebRequest(request, travelDemo);
        });
        const order = entries.sort((a, b) => a.seq - b.seq).map(({ entry }) => entry);
        return { history, requests: saved, order };
      });
    },
  };
}
