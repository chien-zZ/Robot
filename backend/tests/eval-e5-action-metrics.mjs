import assert from 'node:assert/strict';

export const actionDiagnostic = 'E5_ACTION_V1 ';

export function actionMetrics(t, protocol, { childProvider = false } = {}) {
  const start = performance.now();
  const phases = [], posts = [], calls = {};
  const elapsed = () => Math.round(performance.now() - start);
  let previous;
  return {
    provider(purpose) { calls[purpose] = (calls[purpose] ?? 0) + 1; },
    async http(fetcher, url, options) {
      const action = options?.method === 'POST' && new URL(url).pathname.endsWith('/action');
      const started = elapsed();
      let response;
      try { return response = await fetcher(url, options); }
      finally {
        if (action) posts.push({ decision: JSON.parse(options.body).decision, status: response?.status ?? null, elapsedMs: elapsed() - started });
      }
    },
    async checkpoint(pool, readEffects, id, expectedChanges = [0, 0, 0]) {
      const [{ rows: [attempts] }, effects] = await Promise.all([pool.query(`SELECT count(*)::int AS reserved,
        count(*) FILTER (WHERE receipt->'result'->>'ok'='true')::int AS confirmed,
        count(*) FILTER (WHERE receipt IS NULL)::int AS unresolved
        FROM web_task_attempts WHERE identity ? 'actionId'`), readEffects()]);
      const state = { attempts, labelRows: effects.labels.length, freeSlots: effects.cabinets[0].freeSlots };
      const delta = previous ? { reservations: state.attempts.reserved - previous.attempts.reserved,
        labelsAdded: state.labelRows - previous.labelRows, slotsAllocated: previous.freeSlots - state.freeSlots } : null;
      if (delta) assert.deepEqual(Object.values(delta), expectedChanges);
      phases.push({ id, offsetMs: elapsed(), posts: posts.splice(0), state, delta });
      previous = state;
    },
    emit(wholeGoalCompleted) {
      t.diagnostic(actionDiagnostic + JSON.stringify({ protocol, phases, wholeGoalCompleted, elapsedMs: elapsed(),
        providerCalls: childProvider ? null : calls, avoidableCalls: null }));
    },
  };
}

export async function assertSanitizedActionHistory(f, history, action) {
  const { rows: [{ evidence }] } = await f.pool.query(`SELECT payload#>>'{proposal,resolved,evidence}' AS evidence
    FROM web_task_events WHERE request_id=$1`, [action.requestId]);
  const serialized = JSON.stringify(history);
  assert.doesNotMatch(serialized,
    /"(?:action|proposal|arguments|identity|resolved|workspace|target|specimen|slotCount|evidence|secret|credentialVersion)"\s*:/u);
  for (const value of [evidence, ...Object.values(action.arguments).filter(value => typeof value === 'string')]) {
    assert.ok(value && !serialized.includes(value), 'History exposed protected action material');
  }
  assert.ok(f.cookies[0] && !serialized.includes(f.cookies[0]), 'History exposed the session cookie');
}
