import { knowledgeProof } from '../../../tests/review-packets.mjs';
import { packet } from '../../../tests/knowledge-handoff-fixture.mjs';
import { sourceList } from './evidence.mjs';

export function smokeConfig(protocol = 'chat') {
  return {
    candidate: { base: 'https://synthetic.invalid', model: 'offline', webSearch: false, protocol },
    pin: { protocol, simulated: true },
    simulate({ row, item }, body, material, call) {
      const send = (text, calls = []) => packet(protocol, text, calls, { stream: call.stream });
      if (call.purpose === 'answer') return send('', [{ id: 'consult', name: 'consult_knowledge', args: '{}' }]);
      const source = sourceList(row).find(s => s.key === 'trip.rate');
      const quote = item.passages.find(p => p.key === source.key).body;
      const answer = quote + '[' + source.id + ']';
      if (['knowledge_answer', 'rewrite'].includes(call.purpose)) return send(answer);
      const wrong = material.draft !== answer;
      const fact = '住宿上限';
      const proof = [{ id: source.id, quote }];
      return send(JSON.stringify(knowledgeProof({
        policy: 'PASS', evidence: wrong ? 'CONTRADICTED' : 'SUPPORTED', issue: wrong ? '上限不符' : '',
        sourceIds: [source.id], needsSearch: false, query: '',
        requirements: [wrong ? { fact, status: 'MISSING_ANSWER', proof } : { fact, status: 'SUPPORTED', proof, answer }],
      })));
    },
  };
}
