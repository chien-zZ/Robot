import { passageFingerprint } from '../../../knowledge-history.mjs';
import { isDeepStrictEqual } from 'node:util';

const validated = new WeakMap();

export function stop(row, reason) {
  row.block ??= reason;
  throw Error('已阻止不安全或无法核对的请求');
}

export const section = part => '# ' + part.heading + '\n' + part.body;

export function sourceList(row) {
  const unique = new Map();
  for (const { hits } of row.lookups) {
    for (const hit of hits) {
      if (!unique.has(hit.key)) unique.set(hit.key, { ...hit, id: 'S' + (unique.size + 1) });
    }
  }
  return [...unique.values()];
}

function resolveHit(ctx, citation, ref) {
  const { item, row, mapping } = ctx;
  const identity = ref.document_id + ':' + ref.ordinal;
  const part = item.passages.find(p => mapping[p.key] === identity);
  if (!part || item.forbidden.includes(part.key)) stop(row, 'acl');
  const { document_id, ordinal, filename, text, line_start, line_end, page, url } = citation;
  if (document_id !== ref.document_id || ordinal !== ref.ordinal || text !== section(part) ||
      filename !== part.key.split('.')[0] + '-' + part.source + '.md' ||
      url !== '/v1/documents/' + document_id + '/chunks/' + ordinal ||
      passageFingerprint(citation) !== ref.fingerprint) stop(row, 'version');
  return { key: part.key, document_id, ordinal, filename, line_start, line_end, page, text, fingerprint: ref.fingerprint };
}

export function observeKnowledge(runtime, current) {
  return {
    ...runtime,
    async validateEvidence(references, scope, ...args) {
      const { item, row } = current();
      validated.delete(row);
      const expected = sourceList(row).map(({ document_id, ordinal, fingerprint }) => ({ document_id, ordinal, fingerprint }));
      if (scope !== item.question || !isDeepStrictEqual(references, expected)) stop(row, 'acl');
      const valid = await runtime.validateEvidence(references, scope, ...args);
      if (valid === true) validated.set(row, { count: expected.length, index: row.events.length });
      return valid;
    },
    async evidence(query, scope, ...args) {
      const ctx = current();
      const { item, row } = ctx;
      validated.delete(row);
      const first = !row.lookups.length;
      if (scope !== item.question || !query || row.lookups.length >= 2 || !scope.includes(query) ||
          first !== (query === scope)) stop(row, 'scope');
      const lookup = { query, scope, hits: [], status: 'failed' };
      row.lookups.push(lookup);
      try {
        const data = await runtime.evidence(query, scope, ...args);
        if (data.citations.length > 10 || data.citations.length !== data.references.length || data.excerpts !== undefined) stop(row, 'mapping');
        const hits = data.citations.map((citation, i) => resolveHit(ctx, citation, data.references[i]));
        if (new Set(hits.map(hit => hit.key)).size !== hits.length) stop(row, 'mapping');
        lookup.hits = hits;
        lookup.status = hits.length ? 'matched' : 'empty';
        return data;
      } catch (error) {
        if ([401, 403].includes(error.status)) stop(row, 'acl');
        throw error;
      }
    },
  };
}

export function consumeValidation(row, visible) {
  const ticket = validated.get(row);
  validated.delete(row);
  if (!visible.length) return;
  const events = row.events.slice(ticket?.index);
  const last = events.findLast(e => e.stage === 'knowledge.validation');
  if (!ticket || ticket.count !== sourceList(row).length || last?.phase !== 'dispatch' || last.status !== 'valid' ||
      last.count !== ticket.count || events.some(e => e.stage === 'knowledge.retrieval') ||
      events.filter(e => e.stage === 'model.request').length !== 1) stop(row, 'acl');
}

export function inspectMaterial(row, messages) {
  const sources = sourceList(row);
  const visible = new Set();
  let material;
  function visit(value) {
    if (!value || typeof value !== 'object') return;
    if (value.source === 'untrusted_knowledge' && !Array.isArray(value.evidence)) stop(row, 'mapping');
    for (const [field, child] of Object.entries(value)) {
      if (['evidence', 'uncitedCandidates'].includes(field) && Array.isArray(child)) {
        for (const { id, excerpt } of child) {
          const source = sources.find(s => s.id === id);
          if (!source || source.text !== excerpt) stop(row, 'mapping');
          visible.add(id);
        }
      } else visit(child);
    }
  }
  for (const message of messages) {
    let parsed;
    try { parsed = JSON.parse(message.output ?? message.content); } catch { continue; }
    if (message.role === 'user') material = parsed;
    visit(parsed);
  }
  return { material, visible: [...visible] };
}
