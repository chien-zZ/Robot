import { createHash } from 'node:crypto';
import { problem } from './http-errors.mjs';
import { reader, interviewReader } from './knowledge-runtime.mjs';
import { rows } from './storage-query.mjs';
import { temporaryDeadlineCheck } from './temporary-access-state.mjs';

const binding = /^[0-9a-f]{32}:[1-9]\d{0,8}:[0-9a-f]{64}$/u;

// Match workflow.reference: sorted JSON keys, Python separators and ASCII-escaped UTF-16 units.
export function passageFingerprint(row) {
  const fields = ['document_id', 'filename', 'line_end', 'line_start', 'ordinal', 'page', 'text'];
  const items = fields.map(key => JSON.stringify(key) + ': ' + JSON.stringify(key === 'ordinal' ? Number(row.ordinal) : row[key] ?? null));
  const json = ('{' + items.join(', ') + '}').replace(/[\x7f-\uffff]/g, unit => '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0'));
  return createHash('sha256').update(json).digest('hex');
}

function citationState(row) {
  if (row.deleted) return 'deleted';
  if (row.restricted) return 'restricted';
  if (row.updated) return 'updated';
  if (row.ordinal == null || passageFingerprint(row) !== row.source.split(':')[2]) return 'unavailable';
  return 'available';
}

async function sourceStates(db, account, keys) {
  const visitor = interviewReader(account);
  const matches = await rows(db, `
    WITH refs AS (
      SELECT source, v.previous_id IS NOT NULL AS replaced, d.id, d.filename,
        d.workspace=CASE WHEN a.is_temporary THEN $3::text ELSE $4::text END
        AND (d.visibility='workspace' OR d.owner=CASE WHEN a.is_temporary THEN $5::text ELSE $6::text END) AS readable
      FROM unnest($1::text[]) AS bindings(source)
      JOIN console_accounts a ON a.id::text=$2 AND a.status='active' AND NOT a.must_change_password
      LEFT JOIN knowledge_replacements v ON v.previous_id=split_part(source,':',1)
      LEFT JOIN documents d ON d.id=coalesce(v.current_id,split_part(source,':',1))
      WHERE NOT a.is_temporary OR ${temporaryDeadlineCheck}
    )
    SELECT source, refs.id IS NULL AS deleted, NOT readable AS restricted,
      replaced AND readable AND EXISTS (SELECT 1 FROM chunks WHERE document_id=refs.id) AS updated,
      c.document_id, CASE WHEN c.ordinal IS NOT NULL THEN refs.filename END AS filename,
      c.ordinal,c.page,c.line_start,c.line_end,c.text
    FROM refs LEFT JOIN chunks c ON readable AND NOT replaced
      AND c.document_id=refs.id AND c.ordinal=split_part(source,':',2)::bigint
  `, [keys, account, visitor['x-kb-workspace'], reader['x-kb-workspace'], visitor['x-kb-principal'], reader['x-kb-principal']]);
  return new Map(matches.map(row => [row.source, citationState(row)]));
}

// All callers have already scoped the records to one authorized conversation window.
export async function projectKnowledgeHistory(db, window, records, forModel) {
  const account = window.startsWith('["web","web-chat","friend",') ? JSON.parse(window)[3] : null;
  const keys = new Set();
  const answers = [];
  for (const record of records) {
    const sources = record.knowledge_sources;
    delete record.knowledge_sources;
    const field = 'reply' in record ? 'reply' : 'answer';
    // NULL denotes an ordinary turn. The migration marks unverifiable legacy knowledge with an empty array.
    if (record[field] == null || sources == null) continue;
    const refs = Array.isArray(sources) ? sources : [];
    // Clarifications bind every candidate for model checks but have no numbered source list to annotate.
    if (!forModel && refs.length && !record[field].includes('\n\n资料来源\n[1] ')) continue;
    for (const ref of refs) {
      if (typeof ref === 'string' && binding.test(ref)) keys.add(ref);
    }
    answers.push({ record, refs });
  }
  let states = new Map();
  if (account && keys.size) {
    try {
      states = await sourceStates(db, account, [...keys]);
    } catch (error) {
      // Only the owner's readback can proceed without a working citation lookup.
      if (forModel) throw error;
    }
  }
  const omit = new Set();
  const current = new Set();
  for (const { record, refs } of answers) {
    const citations = refs.map(ref => states.get(ref) ?? 'unavailable');
    if (!citations.length || citations.some(state => state !== 'available')) {
      if (forModel) omit.add(record);
      else record.citationStates = citations;
    } else if (forModel) {
      for (const ref of refs) current.add(ref);
    }
  }
  if (forModel?.session && current.size) {
    const { pool, session } = forModel;
    session.assertHistory = async () => {
      const visible = await sourceStates(pool, account, [...current]);
      for (const ref of current) {
        if (visible.get(ref) !== 'available') throw problem(409, '历史资料已变化，请重新提问。');
      }
    };
  }
  return forModel ? records.filter(row => !omit.has(row)) : records;
}
