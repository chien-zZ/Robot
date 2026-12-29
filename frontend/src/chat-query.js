import { parseCitationLocation } from './chat-citation.js';

export const DRAFT_NUMBER_RE = /^TRD-[0-9a-f]{32}$/;

export function safeChatQuery(params) {
  const query = new URLSearchParams();
  const approval = params.get('approval');
  if (params.getAll('approval').length === 1 && DRAFT_NUMBER_RE.test(approval)) query.set('approval', approval);
  const citation = parseCitationLocation(params);
  if (citation?.valid && params.getAll('citation').length === 1) {
    query.set('citation', citation.ref);
    if (citation.rangeStatus === 'requested' && params.getAll('start').length === 1 && params.getAll('end').length === 1) {
      query.set('start', citation.start);
      query.set('end', citation.end);
    }
  }
  return query.toString();
}
