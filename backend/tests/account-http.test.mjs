import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { solveChallenge } from 'altcha-lib';
import { deriveKey } from 'altcha-lib/algorithms/pbkdf2';
import { accountNavigation, chatServer, consoleServer } from '../console-api.mjs';
import { hashPassword, passwordRule } from '../account-password.mjs';
import { accountAuth } from '../console-auth.mjs';
import { makeFleet } from '../console-fleet.mjs';
import { loadConsoleSettings } from '../console-settings.mjs';
import { conversationId, conversationMemory } from '../conversation.mjs';
import { apps } from '../../local-dev.mjs';
import { bootstrapFirstAdmin, consoleAccounts } from '../console-accounts.mjs';
import { ConsoleStore } from '../console-store.mjs';
import { consoleSmtp } from '../console-smtp.mjs';
import { accountFixture, adminLogin, isolatedPostgres, loginCookie, passwordsMissingOneClass } from './account-fixtures.mjs';

async function client(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  const request = (path, { method = 'GET', body, cookie, site = origin, headers } = {}) => fetch(origin + path, {
    method, headers: { Origin: site, ...(cookie && { Cookie: cookie }), ...(body && { 'Content-Type': 'application/json' }), ...headers },
    body: body && JSON.stringify(body),
  });
  const post = (path, body, cookie) => request(path, { method: 'POST', body, cookie });
  return { origin, request, post };
}

const challengePath = '/api/register/challenge';
const codePath = '/api/register/code';
const proofClock = () => Math.ceil(Date.now() / 600000) * 600000;
const encodeProof = proof => Buffer.from(JSON.stringify(proof)).toString('base64');

async function solvedProof(browser) {
  const response = await browser.request(challengePath);
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const challenge = await response.json();
  assert.equal(challenge.parameters.algorithm, 'PBKDF2/SHA-256');
  const solution = await solveChallenge({ challenge, deriveKey });
  assert.ok(solution);
  return { challenge, solution };
}

async function sendRegistrationCode(browser, data) {
  return browser.post(codePath, { ...data, altcha: encodeProof(await solvedProof(browser)) });
}

const member = { email: 'member@example.test', password: 'Member8!' };
const firstAdmin = { email: adminLogin.email, password: 'Console-Admin-2026!A' };

function scratch(t) {
  const directory = mkdtempSync(join(tmpdir(), 'robot-account-http-'));
  t.after(() => rmSync(directory, { recursive: true }));
  return directory;
}

test('the admin listener lists only public account fields, with the current role required', async t => {
  const db = await isolatedPostgres(t, '0002_console_accounts');
  const accounts = consoleAccounts(db);
  const auth = accountAuth(accounts, () => assert.fail('unexpected mail delivery'));
  for (const password of [...passwordsMissingOneClass, adminLogin.password]) {
    await assert.rejects(bootstrapFirstAdmin(db, { ...firstAdmin, password }), { name: 'TypeError', message: passwordRule });
  }
  assert.deepEqual(await accounts.list(), []);
  const user = await accounts.register(member.email, await hashPassword(member.password));
  const admin = await bootstrapFirstAdmin(db, firstAdmin);
  const console = await client(t, consoleServer({ accounts, auth }));
  const chat = await client(t, chatServer({ auth }));
  const path = '/api/admin/users';
  assert.equal((await console.request(path)).status, 401);
  const memberCookie = await loginCookie(chat.origin, member);
  assert.equal((await console.request(path, { cookie: memberCookie })).status, 403);
  const cookie = await loginCookie(console.origin, firstAdmin);
  const response = await console.request(path, { cookie });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { users: [admin, user] });
  assert.equal((await console.post(path, { role: 'admin' }, cookie)).status, 404);
  assert.equal((await chat.request(path, { cookie })).status, 404);
  await db.query("UPDATE console_accounts SET role = 'user' WHERE id = $1", [admin.id]);
  assert.equal((await console.request(path, { cookie })).status, 403);
});

test('web history reads existing SQLite turns for the session account and stays off the production admin listener', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'robot-history-http-'));
  let code;
  const { auth } = accountFixture(async (_email, sent) => { code = sent; });
  const fleet = makeFleet([], directory, {});
  t.after(async () => {
    await fleet.close();
    rmSync(directory, { recursive: true });
  });
  const chat = await client(t, chatServer({ auth, channel: fleet.web }));
  const shared = await client(t, consoleServer({ auth, fleet, includeChat: true }));
  const admin = await client(t, consoleServer({ auth, fleet }));
  const path = '/api/chat/history';
  assert.equal((await chat.request(path)).status, 401);
  assert.equal((await shared.request(path)).status, 401);
  assert.equal((await sendRegistrationCode(chat, member)).status, 200);
  const registered = await chat.post('/api/register', { ...member, code });
  assert.equal(registered.status, 200);
  const user = await registered.json();
  const memberCookie = await loginCookie(chat.origin, member);
  const adminCookie = await loginCookie(admin.origin);
  const adminAccount = await (await admin.request('/api/me', { cookie: adminCookie })).json();
  assert.deepEqual(await (await chat.request(path, { cookie: memberCookie })).json(), { history: [] });

  const db = new DatabaseSync(join(directory, 'messages.sqlite3'));
  try {
    const memory = conversationMemory(db);
    const window = (platform, chat) => JSON.stringify(conversationId({ platform, account: 'web-chat', kind: 'friend', chat }));
    memory.remember(window('web', adminAccount.id), '管理员的问题', '管理员的回答');
    memory.remember(window('web', user.id), '第一个问题', '第一个回答');
    memory.remember(window('web', user.id), '第二个问题', '第二个回答');
    memory.remember(window('qq', user.id), 'QQ 的问题', 'QQ 的回答');
  } finally {
    db.close();
  }

  const response = await chat.request(path + '?account=' + adminAccount.id, { cookie: memberCookie });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { history: [
    { question: '第一个问题', reply: '第一个回答' },
    { question: '第二个问题', reply: '第二个回答' },
  ] });
  const own = await shared.request(path + '?account=' + user.id, { cookie: adminCookie });
  assert.deepEqual(await own.json(), { history: [{ question: '管理员的问题', reply: '管理员的回答' }] });
  assert.equal((await admin.request(path, { cookie: adminCookie })).status, 404);
});

test('backend static aliases and navigation follow configured listener ports without trusting request headers', async t => {
  const assets = scratch(t);
  writeFileSync(join(assets, 'index.html'), '<html>管理台</html>');
  writeFileSync(join(assets, 'chat.html'), '<html>网页聊天</html>');
  const worker = 'self.onmessage = () => {};';
  writeFileSync(join(assets, 'altcha-worker.js'), worker);
  const logo = '<svg xmlns="http://www.w3.org/2000/svg"><circle cx="8" cy="8" r="6"/></svg>';
  writeFileSync(join(assets, 'echo-logo.svg'), logo);
  const settingsPath = join(assets, 'settings.json');
  writeFileSync(settingsPath, JSON.stringify({
    port: 8223, webChatPort: 9227, databasePort: 25433, databasePassword: 'synthetic', key: 'a'.repeat(64), slots: [],
  }));
  const { adminPort, webChatPort } = loadConsoleSettings(settingsPath, { webChatEnabled: true });
  const navigation = accountNavigation(adminPort, webChatPort);
  const console = await client(t, consoleServer({ assets, navigation }));
  const chat = await client(t, chatServer({ assets, navigation }));
  for (const path of ['/', '/admin']) {
    const page = await console.request(path);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(await page.text(), '<html>管理台</html>');
  }
  assert.equal(await (await chat.request('/')).text(), '<html>网页聊天</html>');
  assert.equal((await chat.request('/admin')).status, 404);
  for (const listener of [console, chat]) {
    const asset = await listener.request('/altcha-worker.js');
    assert.equal(asset.status, 200);
    assert.equal(asset.headers.get('content-type'), 'text/javascript; charset=utf-8');
    assert.equal(await asset.text(), worker);
    const logoResponse = await listener.request('/echo-logo.svg');
    assert.equal(logoResponse.status, 200);
    assert.equal(logoResponse.headers.get('content-type'), 'image/svg+xml');
    assert.equal(await logoResponse.text(), logo);
    const logoHead = await listener.request('/echo-logo.svg', { method: 'HEAD' });
    assert.equal(logoHead.status, 200);
    assert.equal(logoHead.headers.get('content-type'), 'image/svg+xml');
    assert.equal(await logoHead.text(), '');
    assert.equal((await listener.request('/echo-logo.svg', { method: 'POST' })).status, 404);
    assert.equal((await listener.request('/settings.json')).status, 404);
    const response = await listener.request('/api/auth/config', {
      site: 'https://foreign.test', headers: { 'X-Forwarded-Host': 'foreign.test', 'X-Forwarded-Proto': 'https' },
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { adminUrl: 'http://127.0.0.1:8223/admin', chatUrl: 'http://127.0.0.1:9227/' });
  }
  assert.deepEqual(accountNavigation(adminPort)('foreign.test:8223'), { adminUrl: 'http://127.0.0.1:8223/admin', chatUrl: null });
  assert.deepEqual(accountNavigation(apps.admin.port, apps.chat.port)('localhost:9090'), {
    adminUrl: 'http://localhost:5173/admin', chatUrl: 'http://localhost:9090/',
  });
});

test('registration binds identity to a single-use code and management checks the current role on either listener', async t => {
  let time = proofClock();
  const mail = [];
  const { auth, users } = accountFixture(async (email, code) => mail.push({ email, code }), { now: () => time });
  const knowledge = { manage: (_req, res) => res.end('raw'), admin: (_req, res) => res.end('admin') };
  const smtp = { settings: () => ({ enabled: false }), save: () => assert.fail('unauthorized SMTP write') };
  const admin = await client(t, consoleServer({ auth, smtp, knowledge, fleet: { ids: [] }, tracePath: 'unused' }));
  const seen = [];
  const channel = {
    answer: async id => { seen.push(id); return '测试回答'; },
    reminders: id => [{ id }],
  };
  const chat = await client(t, chatServer({ auth, store: { model: async () => ({ mode: 'model' }) }, channel }));
  const legacyCookie = `robot_chat=${'a'.repeat(64)}; robot_admin=${'b'.repeat(64)}`;
  assert.equal((await chat.request('/api/me', { cookie: legacyCookie })).status, 401);
  assert.equal((await chat.post('/api/chat', { question: '测试问题' }, legacyCookie)).status, 401);
  assert.equal((await admin.post('/api/login', { password: adminLogin.password })).status, 401);
  const sent = await sendRegistrationCode(chat, { email: ' MEMBER@EXAMPLE.TEST ' });
  assert.equal(sent.status, 200);
  assert.deepEqual(await sent.json(), { ok: true });
  assert.equal(mail[0].email, member.email);
  const { code } = mail[0];
  assert.match(code, /^\d{6}$/u);
  assert.equal((await sendRegistrationCode(chat, member)).status, 429);
  assert.equal((await chat.post('/api/register', { ...member, email: adminLogin.email, code })).status, 422);
  for (const password of [...passwordsMissingOneClass, 'Member8! ']) {
    const invalid = await chat.post('/api/register', { ...member, code, password });
    assert.equal(invalid.status, 422);
    assert.deepEqual(await invalid.json(), { message: passwordRule });
    assert.equal(users.has(member.email), false);
  }
  const payload = { ...member, code, id: 'forged', role: 'admin' };
  const results = await Promise.all([chat.post('/api/register', payload), chat.post('/api/register', payload)]);
  assert.deepEqual(results.map(res => res.status).sort(), [200, 422]);
  const account = await results.find(res => res.ok).json();
  assert.deepEqual(account, { id: users.get(member.email).id, email: member.email, role: 'user' });
  assert.equal((await sendRegistrationCode(chat, member)).status, 429);
  const login = await chat.request('/api/login', { method: 'POST', body: member, site: chat.origin.replace('http:', 'https:') });
  assert.equal(login.status, 200);
  const session = login.headers.get('set-cookie');
  assert.match(session, /^robot_session=[a-f0-9]{64}; HttpOnly; SameSite=Strict; Path=\/; Max-Age=28800; Secure$/u);
  assert.deepEqual(await login.json(), account);
  const cookie = session.split(';')[0];
  assert.deepEqual(await (await admin.request('/api/me', { cookie })).json(), account);
  // This stored hash belongs to an account with a password outside the new policy.
  const adminCookie = await loginCookie(admin.origin, adminLogin);
  for (const path of ['/api/bots', '/api/model', '/api/traces', '/api/smtp', '/api/knowledge/library', '/v1/knowledge']) {
    assert.equal((await admin.request(path)).status, 401, path);
    assert.equal((await admin.request(path, { cookie })).status, 403, path);
  }
  assert.equal((await admin.post('/api/smtp/save', { enabled: false }, cookie)).status, 403);
  assert.equal((await admin.request('/v1/knowledge', { cookie: adminCookie })).status, 200);
  assert.equal((await admin.request('/api/knowledge/library', { cookie: adminCookie })).status, 200);
  assert.equal((await chat.request('/v1/knowledge', { cookie: adminCookie })).status, 404);
  const answer = await chat.post('/api/chat', { question: '测试问题', userId: 'forged', role: 'admin' }, `${cookie}; ${legacyCookie}`);
  assert.equal(answer.status, 200);
  assert.equal(answer.headers.get('set-cookie'), null);
  assert.deepEqual(seen, [account.id]);
  assert.deepEqual(await (await chat.request('/api/chat?userId=forged', { cookie })).json(), { reminders: [{ id: account.id }] });
  users.get(adminLogin.email).role = 'user';
  assert.equal((await admin.request('/api/bots', { cookie: adminCookie })).status, 403);
  const out = await admin.post('/api/logout', undefined, cookie);
  assert.equal(out.status, 200);
  assert.match(out.headers.get('set-cookie'), /Max-Age=0/u);
  assert.equal((await chat.request('/api/me', { cookie })).status, 401);
  time += 8 * 3600 * 1000;
  assert.equal((await chat.request('/api/me', { cookie: adminCookie })).status, 401);
});

test('OTP attempts, expiry, and rate limits are enforced without contacting SMTP', async t => {
  let time = proofClock();
  let code;
  const { auth } = accountFixture(async (_email, value) => { code = value; }, { now: () => time });
  const browser = await client(t, chatServer({ auth }));
  const { post, request } = browser;
  assert.equal((await request(codePath, { method: 'POST', body: member, site: 'https://foreign.test' })).status, 403);
  const send = () => sendRegistrationCode(browser, { email: member.email });
  assert.equal((await send()).status, 200);
  const wrong = code === '000000' ? '000001' : '000000';
  for (let attempt = 0; attempt < 5; attempt++) assert.equal((await post('/api/register', { ...member, code: wrong })).status, 422);
  assert.equal((await post('/api/register', { ...member, code })).status, 422);
  for (let attempt = 0; attempt < 4; attempt++) {
    const oldCode = code;
    time += 60000;
    assert.equal((await send()).status, 200);
    assert.notEqual(code, oldCode);
    assert.equal((await post('/api/register', { ...member, code: oldCode })).status, 422);
  }
  time += 60000;
  assert.equal((await send()).status, 429);
  time += 9 * 60000;
  assert.equal((await post('/api/register', { ...member, code })).status, 422);
  let attempts = 0;
  const disabled = accountFixture(async () => {
    attempts++;
    throw Error('private SMTP failure');
  });
  const unavailable = await client(t, chatServer({ auth: disabled.auth }));
  const payload = { email: member.email, altcha: encodeProof(await solvedProof(unavailable)) };
  const failed = await unavailable.post(codePath, payload);
  assert.equal(failed.status, 503);
  assert.doesNotMatch(await failed.text(), /private SMTP failure/u);
  assert.equal((await unavailable.post(codePath, payload)).status, 422);
  assert.equal(attempts, 1);
});

test('only a fresh valid proof can send mail across the two account listeners', async t => {
  let time = proofClock();
  const mail = [];
  const { auth } = accountFixture(async (email, code) => { mail.push({ email, code }); }, { now: () => time });
  const chat = await client(t, chatServer({ auth }));
  const admin = await client(t, consoleServer({ auth }));
  const proof = await solvedProof(chat);
  const submit = (browser, altcha, email = member.email) => browser.post(codePath, { email, altcha });
  const reject = async payload => {
    const response = await submit(admin, payload);
    assert.equal(response.status, 422);
    assert.equal((await response.json()).field, 'altcha');
  };
  await reject(undefined);
  await reject('not base64');
  await reject('a'.repeat(2049));
  await reject(encodeProof({ ...proof, solution: { ...proof.solution, counter: -1 } }));
  const wrongKey = (proof.solution.derivedKey[0] === '0' ? '1' : '0') + proof.solution.derivedKey.slice(1);
  await reject(encodeProof({ ...proof, solution: { ...proof.solution, derivedKey: wrongKey } }));
  const tampered = { ...proof.challenge, parameters: { ...proof.challenge.parameters, cost: 2 ** 32 - 1 } };
  await reject(encodeProof({ ...proof, challenge: tampered }));
  const foreign = await client(t, chatServer({ auth: accountFixture(() => assert.fail('unexpected mail delivery')).auth }));
  assert.equal((await submit(foreign, encodeProof(proof))).status, 422);
  assert.deepEqual(mail, []);

  time = proof.challenge.parameters.expiresAt * 1000;
  await reject(encodeProof(proof));
  assert.deepEqual(mail, []);
  const valid = encodeProof(await solvedProof(admin));
  const both = await Promise.all([submit(chat, valid), submit(admin, valid, 'other@example.test')]);
  assert.deepEqual(both.map(response => response.status).sort(), [200, 422]);
  assert.equal(mail.length, 1);
  assert.equal(mail[0].email, both[0].ok ? member.email : 'other@example.test');
  assert.match(mail[0].code, /^\d{6}$/u);
  assert.equal((await submit(admin, valid, 'third@example.test')).status, 422);
  assert.equal(mail.length, 1);
});

test('challenge issuance has a shared socket limit and recovers in the next window', async t => {
  let time = proofClock();
  const { auth } = accountFixture(() => assert.fail('challenge issuance sent mail'), { now: () => time });
  const chat = await client(t, chatServer({ auth }));
  const admin = await client(t, consoleServer({ auth }));
  for (let index = 0; index < 30; index++) {
    const response = await (index % 2 ? chat : admin).request(challengePath);
    assert.equal(response.status, 200);
    await response.json();
  }
  assert.equal((await chat.request(challengePath)).status, 429);
  time += 60000;
  assert.equal((await admin.request(challengePath)).status, 200);
});

test('isolated PostgreSQL persists user roles and encrypted SMTP settings using migration DDL', async t => {
  const db = await isolatedPostgres(t, '0001_console', '0002_console_accounts', '0003_console_smtp');
  const accounts = consoleAccounts(db);
  const admin = await bootstrapFirstAdmin(db, firstAdmin);
  const user = await accounts.register(member.email, 'synthetic-password-hash');
  assert.equal(user.role, 'user');
  assert.equal((await accounts.account(admin.id)).role, 'admin');
  assert.equal(await accounts.register(admin.email, 'attempted-overwrite'), undefined);
  assert.equal((await accounts.credentials(user.email)).password_hash, 'synthetic-password-hash');
  assert.deepEqual((await db.query('SELECT email_verified_at IS NOT NULL AS verified FROM console_accounts WHERE id = $1', [user.id])).rows,
    [{ verified: true }]);

  const smtpKey = randomBytes(32);
  const password = 'synthetic-smtp-token';
  const settings = { enabled: true, host: 'smtp.example.test', port: 587, secure: false, user: 'mailer', from: 'mailer@example.test' };
  const save = consoleSmtp(new ConsoleStore(db, smtpKey), () => assert.fail('save contacted SMTP'));
  assert.deepEqual(await save.settings(), { enabled: false });
  assert.deepEqual(await save.save({ ...settings, password }), settings);
  const { rows: [{ smtp_secret: encrypted }] } = await db.query('SELECT smtp_secret FROM console_model');
  assert.ok(encrypted);
  assert.doesNotMatch(encrypted, /synthetic|smtp\.example/u);
  const send = consoleSmtp(new ConsoleStore(db, smtpKey), options => {
    assert.equal(options.requireTLS, true);
    assert.deepEqual(options.auth, { user: settings.user, pass: password });
    return { sendMail: async message => assert.match(message.text, /123456/u) };
  });
  assert.deepEqual(await send.settings(), settings);
  await send.sendCode(member.email, '123456');
  assert.deepEqual(await save.save({ enabled: false }), { enabled: false });
});
