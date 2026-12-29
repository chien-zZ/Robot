import pg from 'pg';
import { once } from 'node:events';
import { accountAuth } from '../console-auth.mjs';
import { consoleAccounts } from '../console-accounts.mjs';
import { chatServer } from '../console-api.mjs';
import { makeFleet } from '../console-fleet.mjs';
import { responder } from '../reply.mjs';
import { toolSuccess } from '../tool-result.mjs';
import { passages } from './knowledge-handoff-fixture.mjs';

const { database, modelBase, protocol, directory, pauseAfterFirstReceipt, recovery, timeoutMs = 25_000 } = JSON.parse(process.argv[2]);

class FirstReceiptPool extends pg.Pool {
  query(...args) {
    const [sql, values] = args;
    const result = super.query(...args);
    if (typeof sql !== 'string' || !sql.startsWith('UPDATE web_task_attempts SET receipt=') ||
        values?.[1] !== (recovery?.pauseStep ?? 'measure') || values[3]?.result?.ok !== true) return result;
    return result.then(row => {
      if (row.rowCount !== 1) return row;
      // Pool.query has committed the standalone UPDATE and released its client before resolving.
      process.send({ type: 'first_receipt', taskId: values[0], version: values[2] });
      // Keep the caller from advancing to the dependent step until the test kills this process.
      return new Promise(() => {});
    });
  }
}

const Pool = pauseAfterFirstReceipt ? FirstReceiptPool : pg.Pool;
const pool = new Pool({ ...JSON.parse(process.env.ECHO_TEST_POSTGRES), database });
const fixture = recovery && (await import('./web-tool-recovery-adapter.mjs')).recoveryAdapter(pool, recovery);
const policy = { timeoutMs, ...fixture?.policy };
const candidate = { id: 'recovery', base: modelBase, protocol, model: 'scripted' };

const registration = name => ({
  definition: {
    type: 'function', name, description: 'Obtain a synthetic measurement', strict: false,
    parameters: { type: 'object', properties: { sample: { type: 'integer' } }, required: ['sample'], additionalProperties: false },
  },
  available: () => true, effect: 'none', taskRevision: 1, recovery: { deterministic: true },
  async run({ sample }, _context, { signal }) {
    const response = await fetch(modelBase + '/tool', { method: 'POST', body: JSON.stringify({ name, sample }), signal });
    return toolSuccess(name, await response.json());
  },
});
const localToolRegistrations = ['measure_sample', 'confirm_sample'].map(registration);
const store = {
  pool, model: () => ({ mode: 'model', agentPolicy: policy }),
  knowledge: fixture?.knowledge ?? {
    async evidence() {
      const response = await fetch(modelBase + '/evidence');
      return passages([await response.text()]);
    },
    async validateEvidence() {
      const response = await fetch(modelBase + '/validate');
      return response.json();
    },
  },
  answer(reply, text, history, rules, options) {
    return responder({ reply }, { pool: [candidate], knowledge: store.knowledge })(
      text, history, rules, { ...options, localToolRegistrations: fixture?.registrations ?? localToolRegistrations,
        ...(fixture && { now: fixture.now }) });
  },
};
const fleet = makeFleet([], directory, store);
const auth = accountAuth(consoleAccounts(pool));
const server = chatServer({ store, channel: fleet.web, auth }).listen(0, '127.0.0.1');
await once(server, 'listening');
process.send(`http://127.0.0.1:${server.address().port}`);
