import { toolFailure, toolSuccess } from '../tool-result.mjs';

const labelSpecimen = {
  name: 'label_specimen',
  description: 'Attach a label to a specimen',
  properties: { specimen: { type: 'string' }, label: { type: 'string' } },
  workspace: 'specimen-room',
  target: ({ specimen }) => specimen,
  impact: '新增一条样本标签。',
  canonicalArguments: ({ specimen, label }) => ({ specimen, label: label.toLowerCase() }),
  async write(pool, { label }, { target }, name) {
    await pool.query('INSERT INTO synthetic_specimen_labels (specimen, label) VALUES ($1, $2)', [target, label]);
    return toolSuccess(name, { specimen: target, label });
  },
};

const allocateArchiveSlots = {
  name: 'allocate_archive_slots',
  description: 'Allocate a number of slots in an archive cabinet',
  properties: { slotCount: { type: 'integer', minimum: 1, maximum: 12 } },
  workspace: 'archive-room',
  target: () => 'archive-1',
  impact: '减少指定归档柜的空位数量。',
  async write(pool, { slotCount }, { target }, name) {
    const { rows: [cabinet] } = await pool.query(`UPDATE synthetic_archive_cabinets SET free_slots=free_slots-$2
      WHERE cabinet=$1 AND free_slots >= $2 RETURNING free_slots AS "freeSlots"`, [target, slotCount]);
    return cabinet ? toolSuccess(name, { cabinet: target, allocatedSlots: slotCount, freeSlots: cabinet.freeSlots })
      : toolFailure(name, 'INSUFFICIENT_CAPACITY', '归档柜空位不足。');
  },
};

const operations = [labelSpecimen, allocateArchiveSlots];
export const actionNames = operations.map(operation => operation.name);

export async function setupActionStorage(pool, account, names = actionNames) {
  await pool.query(`CREATE TABLE synthetic_specimen_labels (specimen text NOT NULL, label text NOT NULL);
    CREATE TABLE synthetic_archive_cabinets (cabinet text PRIMARY KEY, free_slots integer NOT NULL CHECK (free_slots >= 0));
    INSERT INTO synthetic_archive_cabinets VALUES ('archive-1', 12);
    CREATE TABLE action_grant (tool text PRIMARY KEY, actor text, workspace text, evidence text)`);
  for (const [index, name] of names.entries()) {
    const { workspace } = operations[index];
    await pool.query("INSERT INTO action_grant VALUES ($1,$2,$3,'v1')", [name, account, workspace]);
  }
}

export async function readActionEffects(pool) {
  const [labels, cabinets] = await Promise.all([
    pool.query('SELECT specimen,label FROM synthetic_specimen_labels ORDER BY specimen,label'),
    pool.query('SELECT cabinet,free_slots AS "freeSlots" FROM synthetic_archive_cabinets ORDER BY cabinet'),
  ]);
  return { labels: labels.rows, cabinets: cabinets.rows };
}

export function registrations(pool, run, names = actionNames) {
  return operations.map((operation, index) => {
    const name = names[index];
    const { description, properties, canonicalArguments } = operation;
    return {
      definition: { type: 'function', name, description, strict: false,
        parameters: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false } },
      effect: 'staged_write', available: () => true, taskRevision: 1, canonicalArguments,
      phase: { allowed: ['ordinary', 'grounded'] },
      authorization: {
        async resolve(args, { db, scope }) {
          const { rows: [grant] } = await db.query('SELECT * FROM action_grant WHERE tool=$1 FOR SHARE', [name]);
          if (grant?.actor !== scope.accountId) return;
          return { ...grant, target: operation.target(args), impact: operation.impact };
        },
      },
      async run(args, _context, state) {
        await run?.('before', state);
        const result = await operation.write(pool, args, state.action, name);
        await run?.('after', state);
        return result;
      },
    };
  });
}
