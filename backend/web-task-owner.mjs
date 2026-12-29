import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { problem } from './http-errors.mjs';
import { first } from './storage-query.mjs';
import { claimableTask, claimableTaskFields, hasWebAction, pendingWebTasks, releaseWebTask, taskFields } from './web-task-state.mjs';

export const taskLeaseMs = 5000;
export const taskConflict = () => problem(409, '任务进度或授权已变化，请重新说明要继续的任务。');
const lease = `clock_timestamp()+${taskLeaseMs}*interval '1 millisecond'`;
const owned = `account_id=$1 AND thread_id=$2 AND id=$3 AND owner_id=$4 AND version=$5
  AND state='running' AND expires_at>clock_timestamp()`;

async function recordEvent(db, scope, task, payload) {
  await db.query(`INSERT INTO web_task_events(account_id,thread_id,request_id,task_id,version,payload)
    VALUES ($1,$2,$3,$4,$5,$6)`, [scope.account, scope.thread, scope.request, task.id, task.version, payload]);
}

export async function openWebTask(db, scope, graph, intent, budget) {
  if ((await pendingWebTasks(db, scope.account, scope.thread)).length >= 12) {
    throw problem(409, '本会话待续办任务较多，请先继续或取消其中一项。');
  }
  const task = await first(db, `INSERT INTO web_tasks
    (id,account_id,thread_id,origin_id,goal,intent,graph,budget,state,owner_id,active_since,expires_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'running',$4,clock_timestamp(),${lease})
    RETURNING ${taskFields}`, [randomUUID(), scope.account, scope.thread, scope.request, scope.goal, intent, graph, budget]);
  await recordEvent(db, scope, task, { action: 'open' });
  return task;
}

export async function claimWebTask(db, scope, { id, version, action, values, sources = {} }, budget) {
  const payload = { id, version, action, values, sources };
  const prior = await first(db, `SELECT task_id,thread_id,payload FROM web_task_events
    WHERE account_id=$1 AND request_id=$2`, [scope.account, scope.request]);
  if (prior) {
    if (prior.thread_id !== scope.thread || !isDeepStrictEqual(prior.payload, payload)) throw taskConflict();
    return { duplicate: true, task: await first(db, `SELECT ${taskFields} FROM web_tasks WHERE id=$1`, [prior.task_id]) };
  }
  const task = await first(db, `SELECT ${claimableTaskFields} FROM web_tasks
    WHERE account_id=$1 AND thread_id=$2 AND id=$3 AND version=$4 AND ${claimableTask}
      ${action === 'approve' ? '' : `AND NOT ${hasWebAction}`} FOR UPDATE`,
  [scope.account, scope.thread, id, version]);
  if (!task) throw taskConflict();
  const inputs = { ...task.inputs, ...Object.fromEntries(Object.entries(values).map(([slot, value]) =>
    [slot, { value, source: sources[slot], requestId: scope.request }])) };
  const next = await first(db, `UPDATE web_tasks SET
    state='running',owner_id=$2,version=version+1,active_since=clock_timestamp(),expires_at=${lease},inputs=$3,budget=$4,active_ms=$5
    WHERE id=$1 RETURNING ${taskFields}`, [id, scope.request, inputs, budget, task.activeMs]);
  await recordEvent(db, scope, next, payload);
  return { task: next, resumedExpired: action === 'resume' && task.state === 'running' };
}

export async function guardWebTask(db, owner, { renew = false, budget } = {}) {
  const params = [owner.account, owner.thread, owner.id, owner.request, owner.version];
  const task = renew || budget
    ? await first(db, `UPDATE web_tasks SET expires_at=${lease},budget=coalesce($6,budget)
      WHERE ${owned} RETURNING ${taskFields}`, [...params, budget ?? null])
    : await first(db, `SELECT ${taskFields} FROM web_tasks WHERE ${owned} FOR UPDATE`, params);
  if (!task) throw taskConflict();
  return task;
}

export async function closeWebTask(db, owner, state, budget) {
  await guardWebTask(db, owner, { budget });
  if (!(await releaseWebTask(db, owner.account, owner.request, state)).rowCount) throw taskConflict();
}
