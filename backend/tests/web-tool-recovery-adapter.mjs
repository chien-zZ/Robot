import { toolSuccess } from '../tool-result.mjs';
import { passages } from './knowledge-handoff-fixture.mjs';

const read = 'read_observation';
const verify = 'verify_observation';
const empty = { type: 'object', properties: {}, additionalProperties: false };
const definition = (name, parameters) => ({ name, parameters, type: 'function', strict: false, description: '合成记录核对' });

export async function setupRecoveryAdapter(pool) {
  await pool.query(`CREATE TABLE recovery_fixture (value integer NOT NULL, fingerprint text NOT NULL);
    INSERT INTO recovery_fixture VALUES (17, repeat('a',64));
    CREATE TABLE recovery_runs (name text NOT NULL, value integer NOT NULL);
    CREATE TABLE recovery_operations (operation jsonb PRIMARY KEY, value integer NOT NULL)`);
}

export function recoveryAdapter(pool, { kind, enabled, revision = 1, fault, date, toolDispatches }) {
  const current = async () => (await pool.query('SELECT * FROM recovery_fixture')).rows[0];
  const note = (name, value) => pool.query('INSERT INTO recovery_runs VALUES ($1,$2)', [name, value]);
  const observation = {
    definition: definition(read, empty), effect: 'read', taskRevision: revision, available: () => true,
    ...(kind === 'fresh' && enabled && { recovery: { freshRead: true } }),
    ...(kind === 'lookup' && enabled && {
      async lookupOperation(operation, { db, signal }) {
        signal.throwIfAborted();
        const { rows: [row] } = await db.query('SELECT value FROM recovery_operations WHERE operation=$1::jsonb', [operation]);
        if (row) return toolSuccess(read, { value: row.value });
      },
    }),
    async run(_args, _context, { operation }) {
      const { value } = await current();
      await note(read, value);
      if (operation) await pool.query('INSERT INTO recovery_operations VALUES ($1,$2)', [operation, value]);
      if (fault === 'unknown') {
        process.send({ type: 'unknown_observation' });
        return new Promise(() => {});
      }
      return toolSuccess(read, { value });
    },
  };
  const confirmation = {
    definition: definition(verify, { ...empty, properties: { value: { type: 'integer' } }, required: ['value'] }),
    effect: 'none', taskRevision: 1, recovery: { deterministic: true }, available: () => true,
    async run({ value }) {
      await note(verify, value);
      return toolSuccess(verify, { value, confirmed: true });
    },
  };
  return {
    registrations: [observation, confirmation], now: () => Date.parse(date ?? '2031-01-01T00:00:00Z'),
    policy: toolDispatches && { toolDispatches },
    knowledge: {
      async evidence() {
        const { value, fingerprint } = await current();
        await note('consult_knowledge', value);
        const evidence = passages([`值班手册登记容量为 ${value}。`]);
        evidence.references[0].fingerprint = fingerprint;
        return evidence;
      },
      async validateEvidence(references) {
        const { value, fingerprint } = await current();
        await note('validate_evidence', value);
        return references.length === 1 && references[0].fingerprint === fingerprint;
      },
    },
  };
}
