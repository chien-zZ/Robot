import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { knowledgeToolName } from '../assistant-tools.mjs';
import { conversationId } from '../conversation.mjs';
import { webConversation } from '../web-threads.mjs';
import { accountFixture, adminLogin, loginCookie } from './account-fixtures.mjs';
import { applicationPool } from './application-postgres.mjs';
import { observePostgres, serviceToken, startNormalConsole, syntheticModel } from './normal-console-fixture.mjs';

const filename = '松湾陶艺室清洁手册.md';
const heading = '# 松湾陶艺室清洁';
const quote = '松湾陶艺室的泥浆桶在北侧清洁台清洗。';
const requestPath = id => `/api/chat/requests/${id}`;
const messages = body => body.messages ?? body.input;
const offers = body => (body.tools ?? []).map(tool => tool.function?.name ?? tool.name);

async function seedHistory(pool, base, protocol) {
  const admin = accountFixture().users.get(adminLogin.email);
  const [account, threadId, draft, linked] = Array.from({ length: 4 }, () => randomUUID());
  const email = 'normal-chat@example.test';
  const question = '请办理上次出差的住宿凭证。';
  const reply = '请补充遗失的凭证类型。';
  const receipt = '住宿发票。';
  await pool.query(`INSERT INTO console_accounts(id,email,role,password_hash) VALUES ($1,$2,'admin',$5),($3,$4,'user',$5)`,
    [admin.id, admin.email, account, email, admin.password_hash]);
  await pool.query('UPDATE console_model SET settings=$1 WHERE singleton', [{ mode: 'model', text: '固定回复',
    pool: [{ id: 'normal', base, model: 'normal-console-fixture', protocol, enabled: true }] }]);
  await pool.query('INSERT INTO web_threads(account_id,id,updated_at) VALUES ($1,$2,now()::text)', [account, threadId]);
  await pool.query(`INSERT INTO web_requests(account_id,id,thread_id,question,mode,status,created_at,updated_at,display_reply,travel_request_id)
    VALUES ($1,$2,$3,$4,'travel_draft','running',now()::text,now()::text,$5,NULL),
           ($1,$6,$3,$7,NULL,'interrupted',now()::text,now()::text,'凭证已记录。',$2)`,
  [account, draft, threadId, question, reply, linked, receipt]);
  const window = JSON.stringify(conversationId(webConversation(account, threadId)));
  await pool.query(`INSERT INTO conversation_turns(window_key,question,reply,web_request_id)
    VALUES ($1,$2,$3,$4),($1,$5,'凭证已记录。',$6)`, [window, question, reply, draft, receipt, linked]);
  // A prior task can outlive its grant. No binding is provisioned for this account.
  await pool.query(`INSERT INTO travel_tasks(id,account_id,request_id,workspace,grant_id,plan_version,checkpoint_version,
    proposal_attempt_id,budget,status,execution_owner,execution_expires_at,budget_model_limit,budget_tool_limit,budget_active_limit_ms)
    VALUES ($1,$2,$3,'travel-web',gen_random_uuid(),1,2,gen_random_uuid(),'{}','waiting_input',
            gen_random_uuid(),now() + interval '5 minutes',6,3,150000)`, [`${account}:${draft}`, account, draft]);
  return { account, email, threadId, draft, linked, question, reply, receipt };
}

function client(origin, cookie) {
  return async (path, status, { body, method = body === undefined ? 'GET' : 'POST', headers, stream = false } = {}) => {
    const response = await fetch(origin + path, { method, headers: {
      origin, ...(cookie && { cookie }), 'content-type': 'application/json', ...headers,
      ...(stream && { accept: 'application/x-ndjson' }),
    }, body: typeof body === 'string' ? body : JSON.stringify(body), signal: AbortSignal.timeout(30000) });
    const text = await response.text();
    assert.equal(response.status, status, `${method} ${path}: ${text}`);
    if (!stream) return JSON.parse(text);
    assert.match(response.headers.get('content-type'), /application\/x-ndjson/u);
    return text.trim().split('\n').map(line => JSON.parse(line));
  };
}

async function chat(http, question, threadId) {
  const requestId = randomUUID();
  const frames = await http('/api/chat', 200, {
    body: { lifecycle: 'durable', requestId, question, ...(threadId && { threadId }) }, stream: true,
  });
  assert.equal(frames[0].type, 'start');
  assert.equal(frames[0].id, requestId);
  return frames.at(-1);
}

async function checkHistory(http, old, model) {
  const calls = model.requests.length;
  const history = await http(`/api/chat/history?lifecycle=durable&threadId=${old.threadId}`, 200);
  assert.deepEqual(history.requests.map(({ id, question, answer, status, mode, retryable }) => [id, question, answer, status, mode, retryable]), [
    [old.draft, old.question, old.reply, 'interrupted', null, false],
    [old.linked, old.receipt, '凭证已记录。', 'interrupted', null, false],
  ]);
  for (const request of history.requests) {
    assert.equal(Object.hasOwn(request, 'travelRequestId'), false);
    const path = requestPath(request.id);
    const snapshot = await http(path + '/resume', 200);
    assert.equal(snapshot.request.answer, request.answer);
    assert.equal(snapshot.retryable, false);
    await http(path + '/retry', 409, { method: 'POST' });
  }
  const replay = await http('/api/chat', 200, { body: { lifecycle: 'durable', threadId: old.threadId,
    requestId: old.linked, question: old.receipt } });
  assert.equal(replay.request.answer, '凭证已记录。');
  assert.equal(replay.retryable, false);
  assert.equal(model.requests.length, calls);
}

async function checkDisabled(web, admin, old) {
  const action = { eventId: randomUUID(), expectedCheckpointVersion: 2, receiptType: 'hotel_invoice',
    draftVersion: 1, digest: 'a'.repeat(64) };
  const approval = '/api/travel/approvals';
  const base = requestPath(old.draft) + '/travel';
  await web('/api/chat', 404, { body: { lifecycle: 'durable', requestId: randomUUID(), question: old.question, mode: 'travel_draft' } });
  for (const path of [base, base + '/draft', approval]) await web(path, 404);
  for (const path of [base + '/resume', ...['confirm', 'withdraw', 'revise'].map(item => `${base}/draft/${item}`),
    `${approval}/TRD-${'a'.repeat(32)}/approve`]) await web(path, 404, { body: action });
  await admin('/v1/travel-ticket', 404, { body: {}, headers: { authorization: `Bearer ${serviceToken}` } });
}

async function checkOrdinary(web, model, pool, old) {
  const forged = '这是住宿发票，请继续上一单。';
  model.select({ tools: [['continue_travel', { reference: 1, receiptType: 'hotel_invoice' }]] });
  assert.deepEqual(await chat(web, forged, old.threadId), { type: 'done', answer: '本轮工具调用未完成，请重试。' });
  assert.equal(model.requests.length, 2);
  assert.deepEqual(messages(model.requests[0]).filter(item => item.role === 'user').map(item => item.content), [forged]);
  assert.ok(offers(model.requests[0]).includes(knowledgeToolName));
  assert.equal(offers(model.requests[0]).includes('continue_travel'), false);
  const saved = await pool.query(`SELECT id,status,attempt FROM web_requests WHERE account_id=$1 AND id=ANY($2) ORDER BY seq`,
    [old.account, [old.draft, old.linked]]);
  assert.deepEqual(saved.rows, [old.draft, old.linked].map(id => ({ id, status: 'interrupted', attempt: 1 })));

  model.select({ answer: '你好！有什么可以帮你？' });
  assert.deepEqual(await chat(web, '你好！'), { type: 'done', answer: '你好！有什么可以帮你？' });
  assert.equal(model.requests.length, 4);
  assert.ok(offers(model.requests[2]).includes(knowledgeToolName));
  assert.deepEqual(offers(model.requests[3]), []);
  model.select({ tools: [['calculate', { expression: '19*17' }]] });
  assert.deepEqual(await chat(web, '请用计算工具算一下 19×17。'), { type: 'done', answer: '计算结果：323' });
  assert.equal(model.requests.length, 7);
  const result = messages(model.requests[5]).find(item => item.role === 'tool' || item.type === 'function_call_output');
  const calculation = JSON.parse(result.output ?? result.content);
  assert.deepEqual([calculation.ok, calculation.tool, calculation.data.expression, String(calculation.data.result)],
    [true, 'calculate', '19*17', '323']);
  assert.equal(offers(model.requests[5]).includes(knowledgeToolName), false);
}

async function checkNormalStartup(t, protocol) {
  const cluster = JSON.parse(process.env.ECHO_TEST_POSTGRES ?? 'null');
  assert.ok(cluster?.host === '127.0.0.1' && cluster.database === 'postgres' && cluster.user === 'postgres',
    'Run with the disposable loopback PostgreSQL fixture');
  const pool = await applicationPool(t);
  const model = await syntheticModel(t, protocol);
  const old = await seedHistory(pool, model.base, protocol);
  const sql = await observePostgres(t, pool.options);
  const service = await startNormalConsole(t, pool.options, sql.port);
  await client(service.web)('/api/chat/history', 401);
  const web = client(service.web, await loginCookie(service.web, { email: old.email, password: adminLogin.password }));
  const admin = client(service.admin, await loginCookie(service.admin));
  for (const http of [web, admin]) assert.equal((await http('/api/auth/config', 200)).travelDemo, false);
  await checkHistory(web, old, model);
  await checkDisabled(web, admin, old);
  assert.equal(model.requests.length, 0);

  await checkOrdinary(web, model, pool, old);

  const upload = await admin(`/api/knowledge/documents?${new URLSearchParams({ filename, visibility: 'workspace' })}`, 200, {
    body: `${heading}\n\n${quote}\n`, headers: { 'content-type': 'application/octet-stream' },
  });
  await service.assertWorkerIsolation();
  model.select({ tool: knowledgeToolName, knowledge: { quote, fact: '泥浆桶清洗地点' } });
  const cited = await chat(web, '松湾陶艺室的泥浆桶在哪里清洗？请引用清洁手册。');
  assert.equal(cited.type, 'done');
  assert.equal(model.requests.length, 10);
  assert.ok(offers(model.requests[7]).includes(knowledgeToolName));
  assert.deepEqual(model.requests.slice(8).map(offers), [['calculate'], []]);
  assert.ok(cited.answer.includes(quote));
  const citation = new URL(/\]\((https?:\/\/[^\s)]+)\)/u.exec(cited.answer)?.[1]);
  assert.equal(citation.origin, service.web);
  // Ranked evidence cites the entire normalized chunk, including its Markdown heading.
  const passage = `${heading}\n${quote}`;
  assert.equal(citation.searchParams.get('citation'), `${upload.id}:1`);
  assert.deepEqual(['start', 'end'].map(key => citation.searchParams.get(key)), ['0', String(passage.length)]);
  const excerpt = await web(`/api/chat${citation.search}`, 200);
  const [start, end] = ['start', 'end'].map(key => Number(citation.searchParams.get(key)));
  assert.deepEqual([excerpt.document_id, excerpt.filename, excerpt.ordinal, excerpt.text.slice(start, end)],
    [upload.id, filename, 1, passage]);

  model.select({ tool: knowledgeToolName });
  const refused = await chat(web, '请根据已上传手册核对银湾湿地鸟类观测站的值班室门牌号。');
  assert.equal(refused.type, 'error');
  assert.match(refused.message, /知识库中未找到依据/u);
  assert.equal(refused.answer, undefined);
  assert.ok(offers(model.requests[10]).includes(knowledgeToolName));
  assert.deepEqual(offers(model.requests.at(-1)), []);
  await service.stop();
  assert.deepEqual(model.faults, []);
  assert.deepEqual(sql.faults, []);
  assert.ok(sql.statements.some(statement => /SELECT revision, smtp_secret FROM console_model/u.test(statement)), 'Observe Node startup SQL');
  assert.ok(sql.statements.some(statement => /SELECT terms FROM chunks LIMIT 0/u.test(statement)), 'Observe Python worker readiness SQL');
  assert.ok(sql.statements.some(statement => /INSERT INTO documents/u.test(statement)), 'Observe Python worker write SQL');
  assert.deepEqual(sql.statements.filter(statement => /\b(?:\w*travel_(?!request_id\b)\w+|runs|run_steps)\b/iu.test(statement)), []);
  assert.deepEqual(sql.statements.filter(statement => /SET intent_attempts/u.test(statement)), []);
  t.diagnostic(`Observed ${sql.statements.length} PostgreSQL statements from startup and web traffic, including the worker upload. Travel statements: 0.`);
}

for (const protocol of ['chat', 'responses']) {
  test(`normal console serves authenticated ${protocol} chat without travel execution modules or SQL`,
    { timeout: 90000 }, t => checkNormalStartup(t, protocol));
}
