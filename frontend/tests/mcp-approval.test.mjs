import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSelectionsPayload, createToolSelectionState } from '../src/mcp-tools.js';
import {
  DEFAULT_OAUTH_HOURS, DEFAULTS, GLOBAL_AGENT_POLICY, LIMIT_BOUNDS, OAUTH_HOUR_OPTIONS,
  fp, json, makeServer, mountAdmin, tick,
} from './mcp-helpers.mjs';

const read = {
  name: 'lookup', fingerprint: fp('1'), canRead: true, canWrite: true, readOnly: 'attestation_required',
  schema: { type: 'object' }, state: 'approved', personal: true, access: 'read', readOnlyAttested: true,
};
const write = {
  ...read, name: 'annotate', fingerprint: fp('2'), canRead: false, readOnly: 'blocked',
  access: 'write', risk: 'R2', readOnlyAttested: false, helpers: { preview: 'check', receipt: 'query' },
};

test('Retest only preserves matching, still eligible approvals with original scope and risk', () => {
  const tools = [read, write];
  const draft = tools.map(item => ({ ...item, state: undefined, access: 'read', risk: null, personal: false }));
  const build = previous => buildSelectionsPayload(draft, createToolSelectionState(draft, previous));
  assert.deepEqual(build(tools).selections, [
    { name: 'lookup', fingerprint: fp('1'), personal: true, access: 'read', attestedReadOnly: true },
    { name: 'annotate', fingerprint: fp('2'), personal: true, access: 'write', risk: 'R2' },
  ]);
  assert.deepEqual(build([{ ...read, state: 'held' }, { ...write, fingerprint: fp('3') }]).selections, []);
  assert.deepEqual(build([{ ...write, risk: 'R3' }]).selections, []);
  assert.deepEqual(build(null).selections, []);
  draft[1].canWrite = false;
  assert.deepEqual(build([write]).selections, []);
});

test('OAuth changes invalidate approvals and writes require explicit non-destructive classification', async t => {
  const server = makeServer();
  const calls = [];
  const { document } = mountAdmin(t, { fetchImpl: async (url, init) => {
    if (url === '/api/me') return json({ id: 'a1', email: 'admin@example.test', role: 'admin' });
    if (url === '/api/auth/config') return json({});
    if (url === '/api/mcp') {
      return json({
        servers: [server], defaults: DEFAULTS, limitBounds: LIMIT_BOUNDS,
        oauthHourOptions: OAUTH_HOUR_OPTIONS, defaultOAuthHours: DEFAULT_OAUTH_HOURS,
      });
    }
    if (url === '/api/model') return json({ agentPolicy: GLOBAL_AGENT_POLICY });
    if (url.endsWith('/tools')) return json({ revision: 1, tools: [read, write] });
    if (url.endsWith('/metrics')) return json({ records: [] });
    const body = JSON.parse(init.body);
    calls.push(body);
    if (url.endsWith('/test')) return json({ tools: [read, write], draftId: 'd1', oauthHours: body.oauthHours });
    return json({ server });
  } });
  await tick();
  const get = selector => document.querySelector(selector);
  get('[data-action=edit-server]').click();
  const oauth = {
    authorizationEndpoint: 'https://auth.example.org/start', tokenEndpoint: 'https://auth.example.org/token',
    clientId: 'demo', redirectUri: 'https://chat.example.org/api/me/mcp/oauth/callback', scope: 'read',
  };
  for (const [key, value] of Object.entries(oauth)) {
    const input = get(`[data-field="oauth.${key}"]`);
    input.value = value;
    input.oninput();
  }
  const save = get('[data-action=save-mcp]');
  assert.ok(save.disabled);
  get('[data-action=test-mcp]').click();
  await tick();
  assert.deepEqual(calls[0].oauth, oauth);
  assert.equal(get('[data-select-tool=annotate]').checked, false);
  get('[data-select-tool=annotate]').click();
  assert.ok(save.disabled);
  const set = (name, policy) => {
    const select = get(`[data-tool-name="${name}"] select`);
    select.value = policy;
    select.onchange();
  };
  set('annotate', 'R1');
  assert.match(get('.mcp-approval').textContent, /check.*query/);
  get('[data-select-tool=lookup]').click();
  set('lookup', 'shared');
  assert.ok(save.disabled);
  get('[data-attest-tool=lookup]').click();
  set('lookup', 'R2');
  assert.equal(get('[data-attest-tool=lookup]'), null);
  save.click();
  await tick();
  assert.deepEqual(calls[1].oauth, oauth);
  assert.deepEqual(calls[1].selections, [
    { name: 'lookup', fingerprint: fp('1'), personal: true, access: 'write', risk: 'R2' },
    { name: 'annotate', fingerprint: fp('2'), personal: true, access: 'write', risk: 'R1' },
  ]);
});
