import { fileURLToPath } from 'node:url';
import { createConsolePool, loadConsoleSettings } from './console-settings.mjs';
import { rows } from './storage-query.mjs';
import { parseArgs } from 'node:util';

const { positionals: [command, target], values } = parseArgs({
  allowPositionals: true,
  options: {
    platform: { type: 'string' }, slot: { type: 'string' }, stage: { type: 'string' },
    status: { type: 'string' }, tool: { type: 'string' }, since: { type: 'string' },
  },
});
const path = fileURLToPath(new URL('../.qq-console/settings.json', import.meta.url));
const pool = createConsolePool(loadConsoleSettings(path, { webChatEnabled: false }).settings);
try {
  if (command === 'list' || command === 'show') {
    const since = values.since ? Date.parse(values.since) : 0;
    if (!Number.isFinite(since) || (command === 'show' && !target)) throw Error('需要有效的起始时间或 trace_id');
    const filters = [target, values.platform, values.slot, values.stage, values.status, values.tool]
      .map(value => value ?? null);
    const records = await rows(pool, `
      SELECT t.id AS trace_id,t.platform,t.slot,t.scope,e.id,e.at::float8,e.stage,e.status,e.tool,e.detail,e.body_status,b.content
      FROM event e JOIN trace t ON t.id=e.trace_id
      LEFT JOIN body b ON $1::boolean AND b.id=e.id
      WHERE ($2::text IS NULL OR t.id=$2) AND ($3::text IS NULL OR t.platform=$3) AND ($4::text IS NULL OR t.slot=$4)
        AND ($5::text IS NULL OR e.stage=$5) AND ($6::text IS NULL OR e.status=$6) AND ($7::text IS NULL OR e.tool=$7) AND e.at>=$8
      ORDER BY ${command === 'show' ? 'e.seq ASC' : 'e.at DESC,e.seq DESC'}
      LIMIT ${command === 'show' ? '2000' : '200'}
    `, [command === 'show', ...filters, since]);
    for (const { content, ...row } of records) {
      row.detail = JSON.parse(row.detail);
      if (content !== null) {
        try { row.body = JSON.parse(content); }
        catch { row.body_status = 'unreadable'; }
      }
      console.log(JSON.stringify(row));
    }
  } else throw Error('用法: node backend/agent-trace-cli.mjs list | show TRACE_ID');
} finally {
  await pool.end();
}
