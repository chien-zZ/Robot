import { randomBytes, randomInt } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { createChallenge, verifySolution } from 'altcha-lib';
import { deriveKey } from 'altcha-lib/algorithms/pbkdf2';
import { problem } from './http-errors.mjs';

const ttl = 3 * 60 * 1000;
const maxCounter = 1200;
const maxIssued = 480;
const maxCryptoJobs = 4;
const invalidProof = () => problem(422, '请重新完成人机验证', { field: 'altcha' });

function readProof(payload) {
  if (typeof payload !== 'string' || payload.length > 2048 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(payload)) throw invalidProof();
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(payload, 'base64').toString('utf8'));
  } catch {
    throw invalidProof();
  }
  const { counter, derivedKey } = parsed?.solution ?? {};
  if (!Number.isInteger(counter) || counter < 0 || counter >= maxCounter ||
      typeof derivedKey !== 'string' || !/^[a-f0-9]{64}$/u.test(derivedKey)) throw invalidProof();
  return { challenge: parsed.challenge, solution: { counter, derivedKey } };
}

export function registrationProof(now) {
  const issued = new Map();
  const hmacSignatureSecret = randomBytes(32).toString('hex');
  let active = 0;

  async function runCrypto(run) {
    if (active >= maxCryptoJobs) throw problem(429, '人机验证请求过多，请稍后重试');
    active++;
    try {
      return await run();
    } finally {
      active--;
    }
  }

  return {
    async issue() {
      const time = now();
      for (const [signature, challenge] of issued) {
        if (challenge.parameters.expiresAt * 1000 <= time) issued.delete(signature);
      }
      return runCrypto(async () => {
        if (issued.size + active > maxIssued) throw problem(429, '人机验证请求过多，请稍后重试');
        const challenge = await createChallenge({
          algorithm: 'PBKDF2/SHA-256', cost: 1000, keyPrefixLength: 4, counter: randomInt(600, maxCounter),
          expiresAt: Math.floor((time + ttl) / 1000), deriveKey, hmacSignatureSecret,
        });
        issued.set(challenge.signature, challenge);
        return challenge;
      });
    },
    async consume(payload, limit) {
      const proof = readProof(payload);
      const signature = proof.challenge?.signature;
      const challenge = issued.get(signature);
      if (!challenge || challenge.parameters.expiresAt * 1000 <= now() || !isDeepStrictEqual(proof.challenge, challenge)) {
        throw invalidProof();
      }
      limit();
      await runCrypto(async () => {
        const { verified } = await verifySolution({ challenge, solution: proof.solution, deriveKey, hmacSignatureSecret });
        if (!verified || challenge.parameters.expiresAt * 1000 <= now()) throw invalidProof();
        // The delete is the single consumption point for all listeners.
        if (!issued.delete(signature)) throw invalidProof();
      });
    },
  };
}
