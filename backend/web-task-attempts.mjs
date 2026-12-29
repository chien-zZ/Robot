import { isDeepStrictEqual } from 'node:util';
import { first, rows } from './storage-query.mjs';
import { guardWebTask, taskConflict } from './web-task-owner.mjs';

export const fitsTaskReceipt = receipt => Buffer.byteLength(JSON.stringify(receipt)) <= 40000;

export function readTaskAttempts(db, task, { lock = false } = {}) {
  return rows(db, `SELECT step_id AS "stepId",identity,receipt,version FROM web_task_attempts WHERE task_id=$1${lock ? ' FOR SHARE' : ''}`, [task]);
}

export async function reserveTaskAttempt(db, owner, step, identity, limits, { replaces, perTool = Infinity } = {}) {
  await guardWebTask(db, owner);
  const attempts = await readTaskAttempts(db, owner.id);
  if (replaces && !attempts.some(item => item.stepId === replaces && item.version < owner.version &&
      isDeepStrictEqual(item.identity, identity))) return false;
  if (!identity.actionId && attempts.some(item => item.stepId !== replaces && item.version < owner.version &&
      item.identity.capability === identity.capability &&
      (item.identity.input === identity.input || (identity.normalized && !item.identity.normalized)))) return false;
  if (attempts.length >= limits.toolDispatches ||
      attempts.filter(item => item.identity.capability === identity.capability).length >= Math.min(limits.toolDispatchesPerTool, perTool)) {
    return false;
  }
  return Boolean(await first(db, `INSERT INTO web_task_attempts(task_id,step_id,version,identity) VALUES ($1,$2,$3,$4)
    ON CONFLICT DO NOTHING RETURNING step_id`, [owner.id, step, owner.version, identity]));
}

export async function settleTaskAttempt(db, owner, step, receipt) {
  // The claiming fence owns this outcome even after cancellation or expiry.
  const changed = await db.query(`UPDATE web_task_attempts SET receipt=$4
    WHERE task_id=$1 AND step_id=$2 AND version=$3 AND receipt IS NULL`, [owner.id, step, owner.version, receipt]);
  if (!changed.rowCount) throw taskConflict();
}
