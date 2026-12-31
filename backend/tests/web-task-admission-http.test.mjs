import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { knowledgeToolName } from '../assistant-tools.mjs';
import { loginCookie } from './account-fixtures.mjs';
import { assertDelivered, assertRejected, endpoint, openAdmissionWeb, step } from './web-task-admission-fixture.mjs';
import { holdTraceWrite } from './web-lifecycle-fixture.mjs';

async function assertCalls(pool, expected) {
  const { rows } = await pool.query('SELECT count(*)::int AS count FROM mcp_calls');
  assert.equal(rows[0].count, expected);
}

const dependent = (id, capability, predecessor) =>
  step(id, capability, [predecessor], [{ source: 'result', ref: predecessor }]);

async function withdrawDuringCompletion(pool) {
  // The save holds a server row lock. Inject the actual row change in that transaction before the delivery guard.
  await pool.query(`CREATE FUNCTION revoke_task_server() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.status='completed' THEN
        UPDATE mcp_servers SET enabled=false,dispatch_revision=dispatch_revision+1 WHERE endpoint='${endpoint}';
      END IF;
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER revoke_task_before_delivery AFTER UPDATE OF status ON web_requests
    FOR EACH ROW EXECUTE FUNCTION revoke_task_server()`);
}

for (const protocol of ['chat', 'responses']) {
  test(`${protocol} authenticates phase admission for exclusive first offers and legal successors`, { timeout: 30000 }, async t => {
    const f = await openAdmissionWeb(t, protocol);
    const lookup = step('lookup', knowledgeToolName);
    const calc = dependent('sum', 'calculate', 'lookup');
    const proposals = [
      { steps: [lookup, step('same-batch', 'calculate')] },
      { steps: [lookup, dependent('repeat', knowledgeToolName, 'lookup')] },
      { steps: [step('clock', 'get_current_time'), dependent('delayed', knowledgeToolName, 'clock')] },
      { steps: [lookup, dependent('wrong-phase', 'get_current_time', 'lookup')] },
      { steps: [lookup, calc], policy: { toolBatches: 1 } },
      { steps: [lookup, calc], policy: { generationRequests: 2, finalizeWithEvidence: true } },
    ];
    for (const spec of proposals) assertRejected(await f.read(await f.submit(spec)));
    const policy = { toolBatches: 2, generationRequests: 4, finalizeWithEvidence: true };
    const grounded = assertDelivered(await f.read(await f.submit({ steps: [lookup, calc], policy })));
    assert.deepEqual(grounded.taskPlan.steps, [lookup, calc]);
    const ordinary = [step('instant', 'get_current_time'), step('sum', 'calculate')];
    assert.deepEqual(assertDelivered(await f.read(await f.submit({ steps: ordinary }))).taskPlan.steps, ordinary);
  });

  test(`${protocol} checks MCP cooldown and shared UTC quota without reservations`, { timeout: 30000 }, async t => {
    const f = await openAdmissionWeb(t, protocol, { external: true });
    const { pool, serverId, toolIds, toolNames } = f;
    const steps = [step('one', toolNames[0]), step('two', toolNames[1])];
    await pool.query("UPDATE mcp_health SET cooldown_until=now()+interval '5 minutes' WHERE server_id=$1", [serverId]);
    assertRejected(await f.read(await f.submit({ steps, cooling: true })));
    await assertCalls(pool, 0);
    await pool.query('UPDATE mcp_health SET cooldown_until=NULL WHERE server_id=$1', [serverId]);
    await pool.query(`INSERT INTO mcp_calls(server_id,tool_id,server_revision,kind,turn_id,call_key,dispatched,finished_at,outcome)
      VALUES ($1,$2,1,'tool',$3,'fixture-usage',true,now(),'ok')`, [serverId, toolIds[0], randomUUID()]);
    for (const [daily, monthly, graph] of [[1, 5, steps.slice(0, 1)], [5, 1, steps.slice(0, 1)], [2, 2, steps]]) {
      await pool.query('UPDATE mcp_servers SET daily_limit=$2,monthly_limit=$3 WHERE id=$1', [serverId, daily, monthly]);
      assertRejected(await f.read(await f.submit({ steps: graph })));
      await assertCalls(pool, 1);
    }
    await pool.query('UPDATE mcp_servers SET daily_limit=3,monthly_limit=3 WHERE id=$1', [serverId]);
    const answer = assertDelivered(await f.read(await f.submit({ steps })));
    assert.deepEqual(answer.taskPlan.steps, steps);
    await assertCalls(pool, 1);
  });

  for (const target of ['tool', 'account']) {
    test(`${protocol} drops a reviewed MCP proposal after ${target} withdrawal before save`, { timeout: 30000 }, async t => {
      const f = await openAdmissionWeb(t, protocol, { external: true });
      const held = await holdTraceWrite(t, f.pool, (stage, status) => stage === 'reply.review' && status === 'approved');
      const job = await f.submit({ steps: [step('one', f.toolNames[0])] });
      try {
        const early = await Promise.race([held.entered, job.received]);
        assert.equal(early, undefined, 'The response ended before the approved review gate: ' + JSON.stringify(early?.at(-1)));
        const updated = target === 'tool'
          ? await f.pool.query("UPDATE mcp_tools SET state='off',dispatch_revision=dispatch_revision+1 WHERE id=$1", [f.toolIds[0]])
          : await f.pool.query('UPDATE console_accounts SET credential_version=credential_version+1 WHERE id=$1', [f.accountId]);
        assert.equal(updated.rowCount, 1);
      } finally { held.release(); }
      assertRejected(await f.read(job, target === 'account' ? await loginCookie(f.origin) : undefined), 1);
      await assertCalls(f.pool, 0);
    });
  }

  for (const clarification of [false, true]) {
    const kind = clarification ? 'clarification' : 'graph';
    test(`${protocol} rolls back a reviewed ${kind} when the MCP server changes during completion`, { timeout: 30000 }, async t => {
      const f = await openAdmissionWeb(t, protocol, { external: true });
      const label = '需要比对的样本编号';
      const missing = clarification ? [{ id: 'sample-id', label }] : [];
      const inputs = clarification ? [{ source: 'missing', ref: 'sample-id' }] : [];
      await withdrawDuringCompletion(f.pool);
      const result = await f.read(await f.submit({ steps: [step('one', f.toolNames[0], [], inputs)], missing }));
      assertRejected(result, 1);
      assert.doesNotMatch(JSON.stringify(result), new RegExp(label, 'u'));
      const { rows: [server] } = await f.pool.query('SELECT enabled FROM mcp_servers WHERE id=$1', [f.serverId]);
      assert.equal(server.enabled, true);
      await assertCalls(f.pool, 0);
    });
  }
}
