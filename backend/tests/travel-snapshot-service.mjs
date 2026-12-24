import assert from 'node:assert/strict';
import { once } from 'node:events';
import pg from 'pg';
import { consoleAccounts } from '../console-accounts.mjs';
import { accountAuth } from '../console-auth.mjs';
import { chatServer } from '../console-api.mjs';
import { makeFleet } from '../console-fleet.mjs';

const [payload] = await once(process, 'message');
const [connection, directory] = payload;
const pool = new pg.Pool(connection);
let executionCalls = 0;
const unexpected = () => {
  executionCalls++;
  throw Error('Snapshot service attempted execution');
};
const store = { pool, model: unexpected, answer: unexpected,
  knowledge: { travelDemo: true, travelStep: unexpected, canDraftTravel: unexpected } };
const fleet = makeFleet([], directory, store);
const auth = accountAuth(consoleAccounts(pool));
const server = chatServer({ store, channel: fleet.web, auth }).listen(0, '127.0.0.1');
await once(server, 'listening');
process.send(server.address().port);
await once(process, 'disconnect');
server.closeAllConnections();
await new Promise(resolve => server.close(resolve));
await fleet.close();
await pool.end();
assert.equal(executionCalls, 0, 'Snapshot service attempted execution');
