import { first, rows } from './storage-query.mjs';

export const taskFields = `id,goal,intent,graph,inputs,version,state,budget,active_ms AS "activeMs"`;

const expiredLease = `state='running' AND expires_at<=clock_timestamp()`;
export const hasWebAction = `EXISTS (SELECT 1 FROM web_task_events e WHERE e.task_id=web_tasks.id AND e.payload ? 'proposal')`;
// A pre-card observation graph has no resumable source of truth after its request dies.
// Published cards remain claimable only through the separate approval path.
export const claimableTask = `(state='paused' OR (${expiredLease})) AND (NOT (graph ? 'observed') OR ${hasWebAction})`;
const chargeActive = `active_ms + greatest(0,
    ceil(extract(epoch FROM (least(clock_timestamp(),expires_at)-active_since))*1000)::integer)`;
export const claimableTaskFields = taskFields.replace('active_ms AS "activeMs"',
  `CASE WHEN state='running' THEN ${chargeActive} ELSE active_ms END AS "activeMs"`);
export const expiredTaskRequest = `EXISTS (SELECT 1 FROM web_task_events e JOIN web_tasks t ON t.id=e.task_id
  WHERE e.account_id=r.account_id AND e.request_id=r.id AND t.owner_id=r.id
    AND t.state='running' AND t.expires_at<=statement_timestamp())`;
export const pausedTaskMessage = '任务已暂停，请发送新消息继续。';

export function pendingWebTasks(db, account, thread) {
  return rows(db, `SELECT ${claimableTaskFields}
    FROM web_tasks WHERE account_id=$1 AND thread_id=$2 AND ${claimableTask} AND NOT ${hasWebAction}
    ORDER BY id`, [account, thread]);
}

export function linkedWebTask(db, account, request) {
  return first(db, `SELECT t.id,t.state,t.owner_id AS "ownerId",t.expires_at > clock_timestamp() AS live
    FROM web_task_events e JOIN web_tasks t ON t.id=e.task_id
    WHERE e.account_id=$1 AND e.request_id=$2`, [account, request]);
}

export function releaseWebTask(db, account, request, state) {
  return db.query(`UPDATE web_tasks SET state=$3,version=version+1,active_ms=${chargeActive},
    owner_id=NULL,active_since=NULL,expires_at=NULL
    WHERE account_id=$1 AND owner_id=$2 AND state='running'`, [account, request, state]);
}
