import pg from 'pg';
import { once } from 'node:events';
import { consoleAccounts } from '../console-accounts.mjs';
import { chatServer } from '../console-api.mjs';
import { accountAuth } from '../console-auth.mjs';
import { makeFleet } from '../console-fleet.mjs';
import { responder } from '../reply.mjs';
import { registrations } from './web-action-test-adapters.mjs';

const [database, gap] = process.argv.slice(2);
const pool = new pg.Pool({ ...JSON.parse(process.env.ECHO_TEST_POSTGRES), database });
const store = {
  pool,
  model: () => ({ mode: 'model' }),
  localToolRegistrations: registrations(pool, phase => {
    if (phase !== gap) return;
    process.send({ gap });
    return new Promise(() => {});
  }),
  answer(reply, ...args) {
    const scripted = { id: 'unreachable', base: 'http://127.0.0.1:1', protocol: 'responses', model: 'scripted' };
    return responder({ reply }, { pool: [scripted] })(...args);
  },
};
const fleet = makeFleet([], '.', store);
const auth = accountAuth(consoleAccounts(pool));
const server = chatServer({ store, channel: fleet.web, auth }).listen(0, '127.0.0.1');
await once(server, 'listening');
process.send({ origin: `http://127.0.0.1:${server.address().port}` });
