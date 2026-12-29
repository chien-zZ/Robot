import { reserveSyntheticPost, syntheticCredential, syntheticPricing, syntheticTarget } from '../eval/f3e-ledger.mjs';

export function request(id, maxUsdMicros = 1, phase = 'pilot') {
  return { ...syntheticTarget, id, maxUsdMicros, phase, method: 'POST', redirect: 'error' };
}

export function proof(input = 1) {
  return {
    credential: syntheticCredential,
    pricing: { ...syntheticTarget, authority: syntheticPricing, input, output: 0, reasoning: 0, overhead: 0, tools: 0, surcharges: 0 },
  };
}

export async function simulatePost(directory, attempt, transport) {
  const claim = reserveSyntheticPost(directory, attempt, proof(attempt.maxUsdMicros));
  let result;
  try {
    result = await transport(attempt);
  } catch (error) {
    claim.settle('ambiguous');
    throw error;
  }
  claim.settle(result);
  return claim.number;
}

if (import.meta.main) {
  const [, , directory, id, cost] = process.argv;
  try {
    const claim = reserveSyntheticPost(directory, request(id, Number(cost)), proof());
    process.once('message', disposition => {
      if (disposition === 'crash') process.exit(17);
      claim.settle('success');
      process.disconnect();
    });
    process.send('reserved');
  } catch (error) {
    process.send(error.message);
    process.disconnect();
  }
}
