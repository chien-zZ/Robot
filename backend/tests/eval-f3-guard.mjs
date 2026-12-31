import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { taskPlanName } from '../task-plan.mjs';
import { guardedFetch, openCampaign, providerConfig } from '../eval/f3-guard.mjs';

const root = fileURLToPath(new URL('../../tmp/', import.meta.url));
mkdirSync(root, { recursive: true });
const endpoint = 'https://api.nbility.ai/v1';
const model = 'gpt-6.1-sol';
const key = 'synthetic-f3-token';
const settings = (base = endpoint, name = model) => `LLM_BASE_URL=${base}\nLLM_MODEL=${name}\nLLM_API_KEY=${key}`;
const payload = body => ({ method: 'POST', redirect: 'error', body: JSON.stringify({ model, ...body }) });
const campaignPath = () => join(mkdtempSync(join(root, 'f3-offline-')), 'campaign');

test('provider configuration rejects alternate origins, routing, and model', () => {
  for (const base of [endpoint + '/', 'https://api.nbility.ai', 'https://api.nbility.ai:443/v1', endpoint + '?x=1',
    'https://api.nbility.ai.invalid/v1', 'http://api.nbility.ai/v1', 'https://user@api.nbility.ai/v1']) {
    assert.throws(() => providerConfig(settings(base), 'chat'), /Invalid pilot provider/);
  }
  assert.throws(() => providerConfig(settings(endpoint, 'other'), 'chat'), /Invalid pilot provider/);
  assert.throws(() => providerConfig(settings() + '\nLLM_API_KEY=duplicate', 'chat'), /Invalid pilot provider/);
});

test('ledger excludes concurrent owners and fails closed after a partial reservation', () => {
  const path = campaignPath(), campaign = openCampaign(path);
  assert.throws(() => openCampaign(path), { code: 'EEXIST' });
  assert.equal(campaign.reserve(randomUUID()), 1);
  campaign.close();
  assert.throws(() => campaign.reserve(randomUUID()), /budget unavailable/);
  writeFileSync(join(path, 'posts.log'), '2 incomplete', { flag: 'a' });
  assert.throws(() => openCampaign(path), /ledger invalid/);
  const missing = campaignPath();
  mkdirSync(missing);
  assert.throws(() => openCampaign(missing), { code: 'ENOENT' });
});

test('one campaign charges failures, redirects and both protocol invocations up to four submissions', async () => {
  const path = campaignPath();
  let transportCalls = 0;
  let localCalls = 0;
  let row;
  const post = async () => {
    transportCalls++;
    if (transportCalls === 1) throw Error('synthetic network failure');
    return new Response(null, { status: transportCalls === 2 ? 307 : 429, headers: { location: 'https://blocked.invalid' } });
  };
  for (const protocol of ['chat', 'responses']) {
    const campaign = openCampaign(path);
    try {
      const config = providerConfig(settings(), protocol);
      const send = guardedFetch({ config, campaign, current: () => row, post,
        localFetch: async () => { localCalls++; return new Response(null); } });
      row = undefined;
      await send('http://127.0.0.1:43210/api/login', payload());
      row = { artifactId: randomUUID(), posts: [], wireBlocks: [] };
      const target = endpoint + (protocol === 'chat' ? '/chat/completions' : '/responses');
      for (const [url, options] of [
        [target + '?q=1', payload()], [target.replace('/v1', ''), payload()], [target, { ...payload(), redirect: 'follow' }],
        [target, payload({ web_search_options: {} })], [target, payload({ include: ['web_search_call.action.sources'] })],
        [endpoint + '/other', payload()], [target, payload({ tools: [{ type: 'web_search' }] })],
        [target, payload({ tools: [{ type: 'function', name: taskPlanName, function: { name: taskPlanName } }] })],
        [target, payload({ tools: [{ type: 'function', name: 'read_url', function: { name: 'read_url' } }] })],
        ['http://127.0.0.1:43211/api/login', payload()],
        ['http://127.0.0.1:43210/api/chat', { ...payload(), headers: { authorization: `Bearer ${key}` } }],
      ]) await assert.rejects(send(url, options), /blocked outbound/);
      assert.equal(row.posts.length, 0);
      if (protocol === 'chat') await assert.rejects(send(target, payload()), /synthetic network failure/);
      else assert.equal((await send(target, payload())).status, 429);
      assert.equal((await send(target, payload())).status, protocol === 'chat' ? 307 : 429);
      if (protocol === 'responses') await assert.rejects(send(target, payload()), /budget unavailable/);
      assert.equal(campaign.remaining(), protocol === 'chat' ? 2 : 0);
    } finally { campaign.close(); }
  }
  assert.equal(localCalls, 2);
  assert.equal(transportCalls, 4);
});

test('expanded mode requires welcome success and includes pilot posts in the 48-post ceiling', async () => {
  const path = campaignPath();
  assert.throws(() => openCampaign(path, true), /successful pilot welcome receipt/);
  const pilot = openCampaign(path);
  const artifactId = randomUUID();
  const welcome = { artifactId, case: 'welcome', outcome: 'goal_met',
    checks: { approvedAndSaved: true, expectedAnswer: true, expectedTools: true } };
  try {
    assert.equal(pilot.reserve(artifactId), 1);
    assert.throws(() => pilot.acceptWelcome(welcome), /Invalid pilot welcome/);
    assert.equal(pilot.reserve(artifactId), 2);
    assert.throws(() => pilot.acceptWelcome({ ...welcome, outcome: 'goal_missed' }), /Invalid pilot welcome/);
    pilot.acceptWelcome(welcome);
    assert.equal(pilot.remaining(), 2);
  } finally { pilot.close(); }

  const expanded = openCampaign(path, true);
  try {
    assert.equal(expanded.remaining(), 46);
    const row = { artifactId: randomUUID(), posts: [], wireBlocks: [], planning: true, toolNames: ['probe_offline'] };
    const send = guardedFetch({ config: providerConfig(settings(), 'responses'), campaign: expanded, current: () => row,
      post: async () => new Response(null, { status: 200 }) });
    const tools = [taskPlanName, 'probe_offline'].map(name => ({ name, type: 'function' }));
    await send(endpoint + '/responses', payload({ tools }));
    assert.equal(row.posts[0].number, 3);
    await assert.rejects(send(endpoint + '/responses', payload({ tools: [{ name: 'probe_foreign', type: 'function' }] })), /blocked outbound/);
    for (let n = 4; n <= 48; n++) assert.equal(expanded.reserve(row.artifactId), n);
    await assert.rejects(send(endpoint + '/responses', payload()), /budget unavailable/);
  } finally { expanded.close(); }
  const reopened = openCampaign(path, true);
  try { assert.equal(reopened.remaining(), 0); } finally { reopened.close(); }
});
