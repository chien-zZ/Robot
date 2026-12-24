import assert from 'node:assert/strict';
import { readTaskAttempts } from '../web-task-attempts.mjs';

export async function recoveryPhase(pool, model, client, { thread, request }) {
  const { rows: [task] } = await pool.query(`SELECT id,thread_id,origin_id,state,owner_id,version,inputs,goal,
    graph->'revisions' AS revisions,(SELECT array_agg(version_num ORDER BY version_num) FROM alembic_version) AS migrations
    FROM web_tasks WHERE origin_id=$1`, [request]);
  assert.ok(task, 'The original request must have a durable task');
  const response = await client.request('/api/chat/history?lifecycle=durable&threadId=' + thread);
  assert.equal(response.status, 200);
  const { requests } = await response.json();
  const [attempts, { rows: events }, { rows: saved }] = await Promise.all([
    readTaskAttempts(pool, task.id),
    pool.query(`SELECT request_id AS id,version,payload->>'action' AS action FROM web_task_events WHERE task_id=$1 ORDER BY version`, [task.id]),
    pool.query(`SELECT t.web_request_id AS id,t.reply AS answer FROM conversation_turns t
      JOIN web_task_events e ON e.request_id=t.web_request_id WHERE e.task_id=$1 ORDER BY t.turn`, [task.id]),
  ]);
  const eventIds = new Set(events.map(event => event.id));
  return { task, attempts: attempts.sort((a, b) => a.stepId.localeCompare(b.stepId)), events, saved,
    history: requests.filter(({ id }) => eventIds.has(id)).map(({ id, status, answer }) => ({ id, status, answer })),
    calls: structuredClone(model.calls), syntheses: structuredClone(model.syntheses) };
}
