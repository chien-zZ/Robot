import { loadConsoleSettings, createConsolePool } from '../../../console-settings.mjs';
import { ConsoleStore, unseal } from '../../../console-store.mjs';
import { normalizePool } from '../../../model-pool.mjs';
import { digest } from './catalog.mjs';

export function select(settings) {
  const selected = normalizePool(settings).find(candidate => candidate.enabled && candidate.base.startsWith('https://'));
  if (!selected) throw Error('未找到 HTTPS 候选');
  const url = new URL(selected.base);
  if (url.username || url.password || url.search || url.hash || url.href.replace(/\/+$/u, '') !== selected.base) throw Error('候选地址异常');
  const { base, model, protocol, ttftTimeoutMs, reasoningEffort } = selected;
  const candidate = { id: 'p2', base, model, protocol, ttftTimeoutMs, reasoningEffort, webSearch: false };
  return { candidate, encrypted: selected.secret, policy: settings.agentPolicy };
}

export async function configured(path = new URL('../../../../.qq-console/settings.json', import.meta.url)) {
  const { settings } = loadConsoleSettings(path, { webChatEnabled: false });
  const pool = createConsolePool(settings);
  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN READ ONLY');
      const key = Buffer.from(settings.key, 'hex');
      const { candidate, policy, encrypted } = select(await new ConsoleStore(client, key).model());
      const apiKey = unseal(key, encrypted);
      if (!/^[!-~]{8,512}$/u.test(apiKey) || JSON.stringify(candidate).includes(apiKey)) throw Error('候选凭据异常');
      const pin = { protocol: candidate.protocol, candidateHash: digest(candidate), policy, effort: candidate.reasoningEffort };
      return { candidate, policy, pin, apiKey, secrets: new Set([settings.key, settings.databasePassword]) };
    } finally {
      client.release(true);
    }
  } finally {
    await pool.end();
  }
}
