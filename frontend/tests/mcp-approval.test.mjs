import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSelectionsPayload, createToolSelectionState, isAnonymousServer } from '../src/mcp-tools.js';
import {
  DEFAULT_OAUTH_HOURS, DEFAULTS, GLOBAL_AGENT_POLICY, LIMIT_BOUNDS, OAUTH_HOUR_OPTIONS,
  deferred, fp, json, makeServer, mountAdmin, tick,
} from './mcp-helpers.mjs';

const read = {
  name: 'lookup', fingerprint: fp('1'), canRead: true, canWrite: true, readOnly: 'attestation_required',
  schema: { type: 'object' }, state: 'approved', personal: true, access: 'read', readOnlyAttested: true,
};
const write = {
  ...read, name: 'annotate', fingerprint: fp('2'), canRead: false, readOnly: 'blocked',
  access: 'write', risk: 'R2', readOnlyAttested: false, helpers: { preview: 'check', receipt: 'query' },
};
const declaredRead = {
  name: 'weather', fingerprint: fp('4'), canRead: true, canWrite: false, readOnly: 'declared',
  schema: { type: 'object' }, state: 'off', personal: false, access: 'read', readOnlyAttested: false,
};
const personalRead = { ...declaredRead, name: 'my_calendar', fingerprint: fp('6'), state: 'approved', personal: true };
const helperPreview = { ...declaredRead, name: 'check', fingerprint: fp('a') };
const helperReceipt = { ...declaredRead, name: 'query', fingerprint: fp('b') };
const oauth = {
  authorizationEndpoint: 'https://auth.example.org/start', tokenEndpoint: 'https://auth.example.org/token',
  clientId: 'demo', redirectUri: 'https://chat.example.org/api/me/mcp/oauth/callback', scope: 'read',
};
const pick = (name, hex, extra) => ({ name, fingerprint: fp(hex), ...extra });

function mountMcp(t, { server, tools, refreshTools = tools, testTools = tools, toolsReply = null }) {
  let current = tools;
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
    if (url.endsWith('/tools')) return toolsReply ? toolsReply() : json({ revision: server.revision, tools: current });
    if (url.endsWith('/metrics')) return json({ records: [] });
    if (init?.method !== 'POST') return json({});
    const body = JSON.parse(init.body);
    calls.push(body);
    if (url.endsWith('/tools/save')) return json({ revision: ++server.revision, tools: current });
    if (url.endsWith('/refresh')) return json({ revision: ++server.revision, tools: (current = refreshTools) });
    if (url.endsWith('/test')) return json({ tools: testTools, draftId: 'd1', oauthHours: body.oauthHours });
    return json({ server });
  } });
  const get = selector => document.querySelector(selector);
  const set = (name, policy) => {
    const select = get(`[data-tool-name="${name}"] select`);
    select.value = policy;
    select.onchange();
  };
  return { calls, get, set };
}

test('Retest preserves eligible approvals and wire risks while guarding non-anonymous, helper or uncertain tools', () => {
  const writeR1 = { ...write, name: 'note_r1', fingerprint: fp('5'), risk: 'R1' };
  const tools = [read, write, writeR1];
  const draft = tools.map(item => ({ ...item, state: undefined, access: 'read', risk: null, personal: false }));
  const build = previous => buildSelectionsPayload(draft, createToolSelectionState(draft, { previousTools: previous, anonymous: true }));
  assert.deepEqual(build(tools).selections, [
    pick('lookup', '1', { personal: true, access: 'read', attestedReadOnly: true }),
    pick('annotate', '2', { personal: true, access: 'write', risk: 'R2' }),
    pick('note_r1', '5', { personal: true, access: 'write', risk: 'R1' }),
  ]);
  assert.deepEqual(build([{ ...read, state: 'held' }, { ...write, fingerprint: fp('3') }]).selections, []);
  assert.deepEqual(build([{ ...write, risk: 'R3' }]).selections, []);
  assert.deepEqual(build(null).selections, []);
  draft[1].canWrite = false;
  assert.deepEqual(build([write]).selections, []);

  assert.equal(isAnonymousServer({ auth: { mode: 'none' }, oauth: null }), true);
  assert.equal(isAnonymousServer({ auth: { mode: 'none' }, oauth }), false);
  assert.equal(isAnonymousServer({ auth: { mode: 'bearer' }, oauth: null }), false);
  const helperCatalog = createToolSelectionState([write, helperPreview, helperReceipt, declaredRead], { anonymous: true });
  assert.equal(helperCatalog.get('weather').policy, 'shared');
  assert.equal(helperCatalog.get('check').policy, '');
  assert.equal(helperCatalog.get('query').policy, '');
  for (const [tool, anonymous] of [
    [declaredRead, false],
    [{ ...declaredRead, readOnly: 'attestation_required' }, true],
    [{ ...declaredRead, canWrite: true }, true],
    [{ ...declaredRead, canWrite: undefined }, true],
  ]) {
    assert.deepEqual([false, ''], [
      createToolSelectionState([tool], { anonymous }).get(tool.name).selected,
      createToolSelectionState([tool], { anonymous }).get(tool.name).policy,
    ]);
  }
});

test('Saved and refreshed anonymous catalog keeps R2/personal baselines across toggles and skips helpers for shared default', async t => {
  const dualR2 = { ...write, canRead: true, readOnly: 'declared' };
  const writeR1 = { ...write, name: 'draft_note', fingerprint: fp('5'), risk: 'R1', helpers: null };
  const { calls, get, set } = mountMcp(t, {
    server: makeServer(),
    tools: [personalRead, declaredRead, helperPreview, dualR2, writeR1],
    refreshTools: [
      personalRead, write, { ...writeR1, fingerprint: fp('9'), state: 'held', risk: null },
      { ...declaredRead, name: 'fresh_weather', fingerprint: fp('8'), state: 'off' },
    ],
  });
  await tick();
  const saveBtn = () => get('[data-action="save-tools"]');
  assert.doesNotMatch(get('.mcp-tool-list').textContent, /\bR1\b|\bR2\b/);
  assert.match(get('.mcp-tool-list').textContent, /调用权限/);
  assert.deepEqual([...get('[data-tool-name="draft_note"] select').options].map(o => [o.value, o.textContent]), [
    ['', '请选择调用权限'], ['write', '个人写入'],
  ]);

  // Toggling personal read or R2 off/on and switching policy back preserves baseline
  get('[data-select-tool="my_calendar"]').click();
  get('[data-select-tool="my_calendar"]').click();
  assert.equal(get('[data-tool-name="my_calendar"] select').value, 'personal');
  assert.equal(get('[data-tool-name="my_calendar"] .mcp-approval-hint').dataset.tone, 'warn');
  set('annotate', 'personal');
  set('annotate', 'write');
  get('[data-select-tool="annotate"]').click();
  get('[data-select-tool="annotate"]').click();

  // Declared read defaults to shared with personal warning; helper tool does not default to shared
  get('[data-select-tool="weather"]').click();
  assert.equal(get('[data-tool-name="weather"] select').value, 'shared');
  set('weather', 'personal');
  assert.equal(get('[data-tool-name="weather"] .mcp-approval-hint').dataset.tone, 'warn');
  set('weather', 'shared');
  get('[data-select-tool="check"]').click();
  assert.equal(get('[data-tool-name="check"] select').value, '');
  assert.equal(saveBtn().disabled, true);
  get('[data-select-tool="check"]').click();

  saveBtn().click();
  await tick();
  assert.deepEqual(calls[0].selections, [
    pick('my_calendar', '6', { access: 'read', personal: true }),
    pick('weather', '4', { access: 'read', personal: false }),
    pick('annotate', '2', { access: 'write', risk: 'R2', personal: true }),
    pick('draft_note', '5', { access: 'write', risk: 'R1', personal: true }),
  ]);

  get('[data-action="refresh-tools"]').click();
  await tick();
  get('[data-select-tool="fresh_weather"]').click();
  assert.equal(get('[data-tool-name="fresh_weather"] select').value, 'shared');
  get('[data-select-tool="draft_note"]').click();
  assert.equal(saveBtn().disabled, true);
  set('draft_note', 'write');
  saveBtn().click();
  await tick();
  assert.deepEqual(calls[2].selections, [
    pick('my_calendar', '6', { access: 'read', personal: true }),
    pick('annotate', '2', { access: 'write', risk: 'R2', personal: true }),
    pick('draft_note', '9', { access: 'write', risk: 'R1', personal: true }),
    pick('fresh_weather', '8', { access: 'read', personal: false }),
  ]);
});

test('Saved auth.mode none service with personal OAuth keeps personal reads without defaulting new reads', async t => {
  const { get } = mountMcp(t, { server: makeServer({ oauth }), tools: [personalRead, declaredRead] });
  await tick();
  assert.equal(get('[data-tool-name="my_calendar"] select').value, 'personal');
  assert.equal(get('[data-tool-name="my_calendar"] .mcp-approval-hint').dataset.tone, undefined);
  get('[data-select-tool="weather"]').click();
  assert.equal(get('[data-tool-name="weather"] select').value, '');
  assert.equal(get('[data-action="save-tools"]').disabled, true);
});

test('Draft retest keeps R2/personal baselines on reselect; OAuth blocks shared default and resets writes to R1', async t => {
  const { calls, get, set } = mountMcp(t, {
    server: makeServer(),
    tools: [personalRead, read, write],
    testTools: [personalRead, declaredRead, helperReceipt, read, write],
  });
  await tick();
  get('[data-action=edit-server]').click();
  get('[data-action=test-mcp]').click();
  await tick();
  assert.doesNotMatch(get('.mcp-draft-panel').textContent, /\bR1\b|\bR2\b/);
  get('[data-select-tool=my_calendar]').click();
  get('[data-select-tool=my_calendar]').click();
  assert.equal(get('[data-tool-name=my_calendar] select').value, 'personal');
  get('[data-select-tool=annotate]').click();
  get('[data-select-tool=annotate]').click();
  get('[data-select-tool=query]').click();
  assert.equal(get('[data-tool-name=query] select').value, '');
  get('[data-select-tool=query]').click();
  get('[data-select-tool=weather]').click();
  assert.equal(get('[data-tool-name=weather] select').value, 'shared');
  get('[data-action=save-mcp]').click();
  await tick();
  assert.deepEqual(calls[1].selections, [
    pick('my_calendar', '6', { access: 'read', personal: true }),
    pick('weather', '4', { access: 'read', personal: false }),
    pick('lookup', '1', { access: 'read', personal: true, attestedReadOnly: true }),
    pick('annotate', '2', { access: 'write', risk: 'R2', personal: true }),
  ]);

  calls.length = 0;
  get('[data-action=edit-server]').click();
  for (const [key, value] of Object.entries(oauth)) {
    const input = get(`[data-field="oauth.${key}"]`);
    input.value = value;
    input.oninput();
  }
  const save = get('[data-action=save-mcp]');
  assert.ok(save.disabled);
  get('[data-action=test-mcp]').click();
  await tick();
  assert.equal(get('[data-select-tool=annotate]').checked, false);
  get('[data-select-tool=weather]').click();
  assert.equal(get('[data-tool-name=weather] select').value, '');
  assert.ok(save.disabled);
  get('[data-select-tool=weather]').click();
  get('[data-select-tool=annotate]').click();
  set('annotate', 'write');
  assert.match(get('[data-tool-name=annotate] .mcp-approval').textContent, /check.*query/);
  get('[data-select-tool=lookup]').click();
  set('lookup', 'shared');
  get('[data-attest-tool=lookup]').click();
  set('lookup', 'write');
  assert.equal(get('[data-attest-tool=lookup]'), null);
  save.click();
  await tick();
  assert.deepEqual(calls[1].oauth, oauth);
  assert.deepEqual(calls[1].selections, [
    pick('lookup', '1', { personal: true, access: 'write', risk: 'R1' }),
    pick('annotate', '2', { personal: true, access: 'write', risk: 'R1' }),
  ]);
});

test('Editing while tools are loading or failed blocks unchanged-target retest but allows metadata save and hard change', async t => {
  const errCtx = mountMcp(t, {
    server: makeServer(), tools: [], toolsReply: () => json({ message: 'catalog down' }, 503),
  });
  await tick();
  errCtx.get('[data-action=edit-server]').click();
  assert.equal(errCtx.get('[data-action=test-mcp]').disabled, true);
  errCtx.get('[data-field=notes]').value = '仅更新备注';
  errCtx.get('[data-field=notes]').oninput();
  errCtx.get('[data-action=save-mcp]').click();
  await tick();
  assert.equal(errCtx.calls.length, 1);
  assert.equal(errCtx.calls[0].draftId, undefined);
  assert.equal(errCtx.calls[0].selections, undefined);

  const pending = deferred();
  const loadCtx = mountMcp(t, {
    server: makeServer(), tools: [], testTools: [declaredRead], toolsReply: () => pending.promise,
  });
  await tick();
  loadCtx.get('[data-action=edit-server]').click();
  assert.equal(loadCtx.get('[data-action=test-mcp]').disabled, true);
  const endpoint = loadCtx.get('[data-field=endpoint]');
  endpoint.value = 'https://weather-v2.chukai.io/mcp';
  endpoint.oninput();
  assert.equal(loadCtx.get('[data-action=test-mcp]').disabled, false);
  loadCtx.get('[data-action=test-mcp]').click();
  await tick();
  loadCtx.get('[data-action=save-mcp]').click();
  await tick();
  assert.equal(loadCtx.calls[1].endpoint, 'https://weather-v2.chukai.io/mcp');
  assert.deepEqual(loadCtx.calls[1].selections, []);
});
