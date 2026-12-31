import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';

export const connections = '/api/me/mcp';
export const endpoint = id => '/api/chat/requests/' + id + '/action';
export const approve = action => ({ actionId: action.id, expectedVersion: action.version, eventId: randomUUID(), decision: 'approve' });

export function afterReservation(t, web, action, work) {
  const bind = web.store.mcp.turn;
  t.mock.method(web.store.mcp, 'turn', async (...args) => {
    const turn = await bind(...args);
    const write = turn?.offers.find(item => item.definition.name === action.tool);
    if (!write) return turn;
    const execute = write.execute;
    write.execute = (input, options) => execute(input, { ...options, async reserveAction() {
      const approved = await options.reserveAction();
      await work();
      return approved;
    } });
    return turn;
  });
}

export function oauthApprovalTests(setup, authorize) {
  for (const lose of [false, true]) {
    test('expiry after durable approval preserves the operation and never replays, lost response=' + lose, async t => {
      const f = await setup(t, true);
      await authorize(f, f.user);
      const action = await f.propose();
      afterReservation(t, f, action, async () => {
        f.upstream.access = 'private-renewed';
        await f.pool.query('UPDATE mcp_grants SET access_expires_at=now() WHERE account_id=$1', [f.userId]);
      });
      f.upstream.lose = lose;
      f.upstream.wrong = lose;
      const path = endpoint(action.requestId);
      const result = await f.stream(path, approve(action));
      assert.equal(result.type, lose ? 'error' : 'done', JSON.stringify(result));
      assert.equal(await f.status(path), lose ? 'reconciliation' : 'completed');
      assert.equal((await f.post(path, approve(action), f.user)).status, 409);
      assert.deepEqual(f.upstream.writes, [{ args: action.arguments, operationId: action.id }]);
      assert.equal(f.upstream.calls.find(call => call.params.name === 'assign_label').auth, 'Bearer private-renewed');
    });
  }

  test('refresh outage after reservation leaves the write uncharged and the approval consumed', async t => {
    const f = await setup(t, true);
    await authorize(f, f.user);
    const action = await f.propose();
    const path = endpoint(action.requestId);
    afterReservation(t, f, action, async () => {
      await f.pool.query('UPDATE mcp_grants SET access_expires_at=now() WHERE account_id=$1', [f.userId]);
      f.upstream.outage = true;
    });
    assert.equal((await f.stream(path, approve(action))).type, 'error');
    assert.equal(f.upstream.exchange.get('grant_type'), 'refresh_token');
    f.upstream.outage = false;
    assert.equal(await f.status(path), 'reconciliation');
    assert.equal((await f.post(path, approve(action), f.user)).status, 409);
    const calls = await f.pool.query(`SELECT dispatched,outcome FROM mcp_calls c JOIN mcp_tools t ON t.id=c.tool_id WHERE t.risk IS NOT NULL`);
    assert.deepEqual(calls.rows, [{ dispatched: false, outcome: 'unavailable' }]);
    assert.deepEqual(f.upstream.writes, []);
  });
}
