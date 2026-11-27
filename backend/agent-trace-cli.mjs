import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

const { positionals: [command, target], values } = parseArgs({
  allowPositionals: true,
  options: {
    platform: { type: 'string' }, slot: { type: 'string' }, stage: { type: 'string' },
    status: { type: 'string' }, tool: { type: 'string' }, since: { type: 'string' },
  },
});
const path = new URL('../.qq-console/agent-trace.sqlite3', import.meta.url);
const db = new DatabaseSync(path, { readOnly: true });
db.exec('PRAGMA busy_timeout=1000');
try {
  if (command === 'list' || command === 'show') {
    const since = values.since ? Date.parse(values.since) : 0;
    if (!Number.isFinite(since) || (command === 'show' && !target)) throw Error('需要有效的起始时间或 trace_id');
    const filters = [target, values.platform, values.slot, values.stage, values.status, values.tool]
      .flatMap(value => [value ?? null, value ?? null]);
    const rows = db.prepare(`
      SELECT t.id AS trace_id,t.platform,t.slot,t.scope,e.id,e.at,e.stage,e.status,e.tool,e.detail,e.body_status,b.content
      FROM event e JOIN trace t ON t.id=e.trace_id
      LEFT JOIN body b ON ? AND b.id=e.id
      WHERE (? IS NULL OR t.id=?) AND (? IS NULL OR t.platform=?) AND (? IS NULL OR t.slot=?)
        AND (? IS NULL OR e.stage=?) AND (? IS NULL OR e.status=?) AND (? IS NULL OR e.tool=?) AND e.at>=?
      ORDER BY ${command === 'show' ? 'e.rowid ASC' : 'e.at DESC,e.rowid DESC'}
      LIMIT ${command === 'show' ? '2000' : '200'}
    `).iterate(Number(command === 'show'), ...filters, since);
    for (const { content, ...row } of rows) {
      row.detail = JSON.parse(row.detail);
      if (content !== null) {
        try { row.body = JSON.parse(content); }
        catch { row.body_status = 'unreadable'; }
      }
      console.log(JSON.stringify(row));
    }
  } else throw Error('用法: node backend/agent-trace-cli.mjs list | show TRACE_ID');
} finally {
  db.close();
}
