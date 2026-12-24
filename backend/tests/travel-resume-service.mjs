import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { consoleAccounts } from '../console-accounts.mjs';
import { accountAuth } from '../console-auth.mjs';
import { chatServer } from '../console-api.mjs';
import { makeFleet } from '../console-fleet.mjs';
import { travelWorker } from './travel-resume-fixture.mjs';

const [payload] = await once(process, 'message');
const [connection, directory, fault] = payload;
const disconnected = once(process, 'disconnect');
const pool = new pg.Pool(connection);
const approvalFault = fault?.action === 'lose-approval-result' && fileURLToPath(new URL('./travel-approval-fault.py', import.meta.url));
const knowledge = travelWorker(pool, directory, approvalFault);
const travelStep = knowledge.travelStep;
knowledge.travelStep = async (account, request, step) => {
  if (request === fault?.requestId && step.step_id === 'draft') {
    if (fault.action === 'change-evidence') {
      await pool.query(`UPDATE chunks SET text=text || ' 本段已修改。'
        WHERE document_id IN (SELECT id FROM documents WHERE workspace='travel-web')`);
    } else if (fault.action === 'interrupt' || fault.action === 'interrupt-after-commit') {
      const result = fault.action === 'interrupt-after-commit' ? await travelStep(account, request, step) : undefined;
      process.send({ requestId: request, attemptId: step.attempt_id, draftNumber: result?.data?.draft_number ?? null });
      await disconnected;
      throw Error('Test controller disconnected after observing the reserved draft');
    }
  }
  return travelStep(account, request, step);
};
const unexpected = () => { throw Error('Resume attempted to call the model'); };
const store = { pool, knowledge, model: unexpected, answer: unexpected };
const fleet = makeFleet([], directory, store);
const server = chatServer({ store, channel: fleet.web, auth: accountAuth(consoleAccounts(pool)) }).listen(0, '127.0.0.1');
await once(server, 'listening');
process.send(server.address().port);
await disconnected;
server.closeAllConnections();
await new Promise(resolve => server.close(resolve));
await fleet.close();
await knowledge.close();
await pool.end();
