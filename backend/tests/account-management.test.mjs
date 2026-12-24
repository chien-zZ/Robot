import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { hashPassword } from '../account-password.mjs';
import { bootstrapFirstAdmin, consoleAccounts } from '../console-accounts.mjs';
import { chatServer, consoleServer } from '../console-api.mjs';
import { accountAuth } from '../console-auth.mjs';
import { accountClient, loginCookie } from './account-fixtures.mjs';
import { applicationPool } from './application-postgres.mjs';

const usersPath = '/api/admin/users';
const adminLogin = { email: 'admin@example.test', password: 'Console-Admin-2026!A' };
const memberLogin = { email: 'member@example.test', password: 'Member-Password1!' };
const temporaryPassword = 'Temporary1!';

async function fixture(t, customize = () => {}) {
  const pool = await applicationPool(t);
  const accounts = consoleAccounts(pool);
  const admin = await bootstrapFirstAdmin(pool, adminLogin);
  const member = await accounts.register(memberLogin.email, await hashPassword(memberLogin.password), '测试用户');
  customize(accounts, { admin, member });
  let time = Date.now();
  const auth = accountAuth(accounts, () => assert.fail('Unexpected mail delivery'), { now: () => time });
  const store = { model: () => assert.fail('Restricted session reached model configuration') };
  const knowledge = { admin: () => assert.fail('Restricted session reached the knowledge service') };
  const console = await accountClient(t, consoleServer({ accounts, auth, store, knowledge }));
  const chat = await accountClient(t, chatServer({ auth, store }));
  const cookie = await loginCookie(console.origin, adminLogin);
  const path = usersPath + '/' + member.id;
  const patch = (body, options = {}) => console.request(path, { method: 'PATCH', body, cookie, ...options });
  const reset = body => console.post(path + '/reset-password', body, cookie);
  const events = (query = '') => console.request(path + '/events' + query, { cookie });
  const advanceLoginWindow = () => { time += 60000; };
  return { pool, admin, member, console, chat, cookie, path, patch, reset, events, advanceLoginWindow, store };
}

test('an admin disable ends an open legacy NDJSON stream before its model finishes', { timeout: 15000 }, async t => {
  const { chat, patch, store } = await fixture(t);
  const ready = Promise.withResolvers();
  const finish = Promise.withResolvers();
  store.model = () => ({ mode: 'model' });
  store.answer = async (_settings, _question, _history, _rules, { turn }) => {
    ready.resolve(turn);
    await finish.promise;
    return '停用后的私密回答';
  };
  const cookie = await loginCookie(chat.origin, memberLogin);
  try {
    const response = await fetch(chat.origin + '/api/chat', {
      method: 'POST',
      headers: { Origin: chat.origin, Cookie: cookie, Accept: 'application/x-ndjson', 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: '测试流式回答' }),
      signal: AbortSignal.timeout(8000),
    });
    assert.equal(response.status, 200);
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let received = '';
    while (!received.includes('\n')) {
      const { done, value } = await reader.read();
      assert.equal(done, false);
      received += value;
    }
    const turn = await ready.promise;
    assert.equal(turn.delta, undefined);
    assert.deepEqual(received.trim().split('\n').map(line => JSON.parse(line).type), ['start']);
    assert.equal((await patch({ status: 'disabled' })).status, 200);
    assert.deepEqual(await reader.read(), { done: true, value: undefined });
    assert.equal(turn.signal.aborted, true);
    assert.throws(() => turn.step('停用后的查询进度'), { name: 'AbortError' });
    assert.equal((await chat.request('/api/me', { cookie })).status, 401);
  } finally {
    finish.resolve();
  }
});

test('account management paginates account-scoped events and audits only real role and status changes', async t => {
  const { pool, member, console, chat, cookie, path, patch, events } = await fixture(t);
  const listMember = async () => (await (await console.request(usersPath, { cookie })).json()).users.find(row => row.id === member.id);
  assert.deepEqual(await listMember(), { ...member, status: 'active', lastLoginAt: null });
  assert.deepEqual(await (await events()).json(), { events: [], nextCursor: null });
  assert.equal((await console.request(path + '/events')).status, 401);
  assert.equal((await chat.request(path + '/events', { cookie })).status, 404);
  assert.equal((await console.post('/api/login', { ...memberLogin, email: 'unknown@example.test' })).status, 401);
  assert.equal((await chat.post('/api/login', { ...memberLogin, password: 'incorrect' })).status, 401);
  assert.equal((await listMember()).lastLoginAt, null);
  const memberCookie = await loginCookie(chat.origin, memberLogin);
  assert.equal((await console.request(path + '/events', { cookie: memberCookie })).status, 403);
  assert.equal((await patch({ role: 'admin' }, { cookie: memberCookie })).status, 403);
  assert.equal((await patch({ role: 'admin' }, { site: 'https://example.test' })).status, 403);
  assert.equal((await patch({ role: 'admin', status: 'disabled' })).status, 422);
  assert.equal((await patch({ status: 'invalid' })).status, 422);
  assert.equal((await console.request(usersPath + '/' + randomUUID() + '/events', { cookie })).status, 404);
  assert.equal((await events('?limit=51')).status, 422);
  assert.equal((await events('?before=invalid')).status, 422);
  const lastLoginAt = (await listMember()).lastLoginAt;
  assert.equal(new Date(lastLoginAt).toISOString(), lastLoginAt);
  assert.deepEqual(await (await patch({ role: 'admin' })).json(), {
    user: { ...member, role: 'admin', status: 'active', lastLoginAt },
  });
  assert.equal((await chat.request('/api/me', { cookie: memberCookie })).status, 401);
  assert.equal((await patch({ role: 'admin' })).status, 200);
  const promoted = await loginCookie(chat.origin, memberLogin);
  assert.equal((await console.request(usersPath, { cookie: promoted })).status, 200);
  const repeated = await Promise.all([patch({ status: 'disabled' }), patch({ status: 'disabled' })]);
  assert.deepEqual(repeated.map(res => res.status), [200, 200]);
  assert.equal((await chat.request('/api/me', { cookie: promoted })).status, 401);
  assert.equal((await chat.post('/api/login', memberLogin)).status, 401);
  assert.equal((await patch({ status: 'active' })).status, 200);
  assert.equal((await chat.request('/api/me', { cookie: promoted })).status, 401);

  const first = await (await events('?limit=2')).json();
  assert.ok(first.nextCursor);
  assert.equal((await console.request(usersPath + '/invalid/events', { cookie })).status, 422);
  const admin = (await (await console.request('/api/me', { cookie })).json()).id;
  assert.equal((await console.request(usersPath + `/${admin}/events?before=${first.nextCursor}`, { cookie })).status, 422);
  const rest = await (await events('?before=' + first.nextCursor)).json();
  assert.equal(rest.nextCursor, null);
  const entries = [...first.events, ...rest.events];
  const expected = ['account_enabled', 'login_failed', 'account_disabled', 'login_success', 'role_changed', 'login_success', 'login_failed'];
  assert.deepEqual(entries.map(row => row.kind), expected);
  assert.equal(new Set(entries.map(row => row.id)).size, expected.length);
  for (const row of entries) {
    assert.deepEqual(Object.keys(row).sort(), ['actorEmail', 'id', 'kind', 'occurredAt']);
    assert.equal(new Date(row.occurredAt).toISOString(), row.occurredAt);
    assert.equal(row.actorEmail, row.kind.startsWith('login_') ? null : adminLogin.email);
  }
  assert.equal((await listMember()).lastLoginAt, entries.find(event => event.kind === 'login_success').occurredAt);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM console_account_events')).rows[0].n, entries.length + 1);
  await pool.query("UPDATE console_account_events SET occurred_at = '2026-01-01T00:00:00Z' WHERE account_id = $1", [member.id]);
  const tied = await (await events('?limit=2')).json();
  const older = await (await events('?before=' + tied.nextCursor)).json();
  assert.deepEqual([...tied.events, ...older.events].map(event => event.id), entries.map(event => event.id).sort().reverse());
});

test('temporary password login exposes restricted identity on both listeners and revokes old sessions', async t => {
  const { member, console, chat, cookie, patch, reset, events, advanceLoginWindow } = await fixture(t);
  assert.equal((await patch({ role: 'admin' })).status, 200);
  const firstSession = await loginCookie(chat.origin, memberLogin);
  const secondSession = await loginCookie(console.origin, memberLogin);
  const weak = await reset({ temporaryPassword: 'weak' });
  assert.equal(weak.status, 422);
  assert.equal((await weak.json()).field, 'temporaryPassword');
  const response = await reset({ temporaryPassword });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  for (const old of [firstSession, secondSession]) assert.equal((await chat.request('/api/me', { cookie: old })).status, 401);
  assert.equal((await chat.post('/api/login', memberLogin)).status, 401);
  const temporaryLogin = { email: member.email, password: temporaryPassword };
  const login = await chat.post('/api/login', temporaryLogin);
  assert.equal(login.status, 200);
  const restricted = { ...member, role: 'admin', mustChangePassword: true };
  assert.deepEqual(await login.json(), restricted);
  const firstTempSession = login.headers.get('set-cookie').split(';')[0];
  const repeatedReset = await reset({ temporaryPassword });
  assert.equal(repeatedReset.status, 200);
  assert.deepEqual(await repeatedReset.json(), { ok: true });
  for (const client of [chat, console]) {
    assert.equal((await client.request('/api/me', { cookie: firstTempSession })).status, 401);
  }
  const audit = (await (await events()).json()).events.filter(event => event.kind === 'password_reset');
  assert.deepEqual(audit.map(event => event.actorEmail), [adminLogin.email, adminLogin.email]);
  advanceLoginWindow();
  const tempSession = await loginCookie(chat.origin, temporaryLogin);
  for (const client of [chat, console]) {
    assert.deepEqual(await (await client.request('/api/me', { cookie: tempSession })).json(), restricted);
    assert.equal((await client.request('/api/me/profile', { cookie: tempSession })).status, 403);
  }
  assert.equal((await console.request(usersPath, { cookie: tempSession })).status, 403);
  assert.equal((await console.request('/api/model', { cookie: tempSession })).status, 403);
  assert.equal((await console.post('/api/knowledge/documents', {}, tempSession)).status, 403);
  assert.equal((await chat.post('/api/chat', { question: 'Synthetic test' }, tempSession)).status, 403);
  const password = '/api/me/password';
  const unchanged = await chat.post(password, { currentPassword: temporaryPassword, newPassword: temporaryPassword }, tempSession);
  assert.equal(unchanged.status, 422);
  assert.equal((await unchanged.json()).field, 'newPassword');
  const newPassword = 'Changed-Member2!';
  const changed = await chat.post(password, { currentPassword: temporaryPassword, newPassword }, tempSession);
  assert.deepEqual(await changed.json(), { ok: true });
  assert.match(changed.headers.get('set-cookie'), /Max-Age=0/u);
  assert.equal((await chat.request('/api/me', { cookie: tempSession })).status, 401);
  assert.equal((await chat.post('/api/login', temporaryLogin)).status, 401);
  const next = await loginCookie(chat.origin, { email: member.email, password: newPassword });
  assert.deepEqual(await (await console.request('/api/me', { cookie: next })).json(), { ...restricted, mustChangePassword: false });
  assert.equal((await console.request(usersPath, { cookie: next })).status, 200);
  assert.equal((await console.request(usersPath, { cookie })).status, 200);
});

test('concurrent demotion and disable preserve the last active administrator', async t => {
  const { admin, member, console, chat, cookie, patch, pool } = await fixture(t);
  assert.equal((await patch({ role: 'admin' })).status, 200);
  const secondAdmin = await loginCookie(chat.origin, memberLogin);
  const responses = await Promise.all([
    console.request(usersPath + '/' + admin.id, { method: 'PATCH', body: { role: 'user' }, cookie }),
    patch({ status: 'disabled' }, { cookie: secondAdmin }),
  ]);
  assert.deepEqual(responses.map(result => result.status).sort(), [200, 409]);
  const result = await pool.query("SELECT id FROM console_accounts WHERE status = 'active' AND role = 'admin'");
  assert.deepEqual(result.rows, [{ id: responses[0].ok ? member.id : admin.id }]);
  const audit = await pool.query(`
    SELECT account_id, kind, actor_email FROM console_account_events
    WHERE kind IN ('role_changed', 'account_disabled') ORDER BY occurred_at, id
  `);
  assert.deepEqual(audit.rows, [
    { account_id: member.id, kind: 'role_changed', actor_email: adminLogin.email },
    responses[0].ok
      ? { account_id: admin.id, kind: 'role_changed', actor_email: adminLogin.email }
      : { account_id: member.id, kind: 'account_disabled', actor_email: memberLogin.email },
  ]);
});

test('a login verified before disable cannot issue a cookie after disable and enable', { timeout: 15000 }, async t => {
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const { chat, patch, events } = await fixture(t, (accounts, { member }) => {
    const original = accounts.recordLogin;
    accounts.recordLogin = async (...args) => {
      if (args[2] && args[0] === member.id) {
        entered.resolve();
        await resume.promise;
      }
      return original(...args);
    };
  });
  const pending = chat.post('/api/login', memberLogin);
  try {
    await Promise.race([entered.promise, pending.then(res => assert.fail(`Login completed early: ${res.status}`))]);
    assert.equal((await patch({ status: 'disabled' })).status, 200);
    assert.equal((await patch({ status: 'active' })).status, 200);
  } finally {
    resume.resolve();
  }
  const response = await pending;
  assert.equal(response.status, 401);
  assert.equal(response.headers.get('set-cookie'), null);
  assert.deepEqual((await (await events()).json()).events.map(event => event.kind), ['login_failed', 'account_enabled', 'account_disabled']);
});

test('an administrator reset wins over an in-flight verified self-service password change', { timeout: 15000 }, async t => {
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const { chat, member, reset } = await fixture(t, accounts => {
    const original = accounts.updatePassword;
    accounts.updatePassword = async (...args) => {
      entered.resolve();
      await resume.promise;
      return original(...args);
    };
  });
  const cookie = await loginCookie(chat.origin, memberLogin);
  const pending = chat.post('/api/me/password', { currentPassword: memberLogin.password, newPassword: 'Flight-Change2!' }, cookie);
  try {
    await Promise.race([entered.promise, pending.then(res => assert.fail(`Password change completed early: ${res.status}`))]);
    assert.equal((await reset({ temporaryPassword })).status, 200);
  } finally {
    resume.resolve();
  }
  assert.equal((await pending).status, 409);
  assert.equal((await chat.request('/api/me', { cookie })).status, 401);
  const login = await chat.post('/api/login', { email: member.email, password: temporaryPassword });
  assert.equal(login.status, 200);
  assert.equal((await login.json()).mustChangePassword, true);
});

test('the mutation transaction rejects an actor session invalidated after the HTTP authorization check', { timeout: 15000 }, async t => {
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const { admin, console, chat, cookie, patch, events } = await fixture(t, (accounts, { admin, member }) => {
    const original = accounts.changeAccess;
    accounts.changeAccess = async (...args) => {
      if (args[0] === member.id && args[2] === admin.id) {
        entered.resolve();
        await resume.promise;
      }
      return original(...args);
    };
  });
  assert.equal((await patch({ role: 'admin' })).status, 200);
  const second = await loginCookie(chat.origin, memberLogin);
  const pending = console.request(usersPath + '/' + admin.id, { method: 'PATCH', body: { status: 'disabled' }, cookie: second });
  try {
    await Promise.race([entered.promise, pending.then(res => assert.fail(`Mutation completed early: ${res.status}`))]);
    assert.equal((await patch({ role: 'user' })).status, 200);
  } finally {
    resume.resolve();
  }
  assert.equal((await pending).status, 403);
  assert.equal((await console.request(usersPath, { cookie })).status, 200);
  assert.deepEqual((await (await events()).json()).events.map(event => event.kind), ['role_changed', 'login_success', 'role_changed']);
});
