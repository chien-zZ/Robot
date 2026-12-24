import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { consoleAccounts } from '../console-accounts.mjs';
import { consoleServer } from '../console-api.mjs';
import { accountAuth } from '../console-auth.mjs';
import { conversationId, conversationMemory } from '../conversation.mjs';
import { knowledgeRuntime } from '../knowledge-runtime.mjs';
import { webConversation } from '../web-threads.mjs';
import { accountClient, accountFixture, loginCookie } from './account-fixtures.mjs';
import { quote } from './web-answer-delivery-provider.mjs';

export const root = '/api/chat';
export const draftMarkers = /候选答案开头|东侧水槽|西侧水槽/u;

const serviceToken = 'synthetic-delivery-upload-service';
export function scopedKnowledge(t, directory, pool, workerArgs = ['-m', 'myproject_kb.internal_request']) {
  const { user, database, host, port, password } = pool.options;
  const knowledge = knowledgeRuntime({ connection: { user, dbname: database, host, port, password },
    serviceToken, travelDemo: false, python: process.env.ECHO_TEST_KNOWLEDGE_PYTHON,
    launch: (python, options) => spawn(python, ['-B', ...workerArgs], { ...options, env: {
      ...options.env, MYPROJECT_KB_CHAT_ENABLED: 'false', MYPROJECT_KB_EMBEDDING_ENABLED: 'false',
      MYPROJECT_KB_MODEL_ENV_FILE: join(directory, 'absent-model-settings.env'),
    } }),
  });
  t.after(() => knowledge.close());
  return knowledge;
}

export async function manualUploader(t, knowledge) {
  const admin = await accountClient(t, consoleServer({ knowledge, auth: accountFixture().auth }));
  const cookie = await loginCookie(admin.origin);
  return async (visibility = 'workspace', composition) => {
    const title = composition ? '青榆温室育苗托盘值班手册' : '育苗托盘值班手册';
    const response = await admin.request(`/v1/documents?filename=greenhouse.md&visibility=${visibility}`, {
      method: 'POST', cookie, raw: `# ${title}\n\n` + quote + (composition?.extra ?? ''),
      headers: { 'Content-Type': 'application/octet-stream', Authorization: `Bearer ${serviceToken}`,
        'X-KB-Workspace': 'robot-chat', 'X-KB-Principal': 'robot-admin', 'X-KB-Role': 'writer' },
    });
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json()).id;
  };
}

export async function uploadClient(t, pool, knowledge) {
  const auth = accountAuth(consoleAccounts(pool));
  const admin = await accountClient(t, consoleServer({ auth, knowledge }));
  const cookie = await loginCookie(admin.origin);
  return async (filename, raw, { visibility = 'workspace', replace } = {}) => {
    const query = new URLSearchParams({ filename, ...(!replace && { visibility }) });
    const path = '/api/knowledge/documents' + (replace ? '/' + replace : '') + '?' + query;
    const response = await admin.request(path, { method: replace ? 'PUT' : 'POST', raw, cookie,
      headers: { 'Content-Type': 'application/octet-stream' } });
    assert.equal(response.status, 200, await response.clone().text());
    const { id } = await response.json();
    assert.match(id, /^[a-f0-9]{32}$/u);
    return id;
  };
}

export async function uploadManual(t, knowledge, visibility, composition) {
  return (await manualUploader(t, knowledge))(visibility, composition);
}

export async function* frames(response) {
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^application\/x-ndjson/u);
  let pending = '';
  for await (const part of response.body.pipeThrough(new TextDecoderStream())) {
    const lines = (pending + part).split('\n');
    pending = lines.pop();
    for (const line of lines) yield JSON.parse(line);
  }
  assert.equal(pending, '');
}

export async function snapshot(f, path, cookie, progress = false) {
  const response = await f.http(path, { cookie, progress });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^application\/json/u);
  return response.json();
}

export async function terminalFrames(stream) {
  const terminal = [];
  for await (const frame of stream) {
    if (frame.type === 'progress') assert.doesNotMatch(JSON.stringify(frame), draftMarkers);
    else terminal.push(frame);
  }
  return terminal;
}

export async function assertUnpublished(f, account, threadId, body) {
  const path = `${root}/requests/${body.requestId}`;
  for (const endpoint of [path, path + '/resume']) assert.equal((await snapshot(f, endpoint)).request.answer, null);
  assert.equal((await (await f.http(root, { body })).json()).request.answer, null);
  const saved = await snapshot(f, `${root}/history?lifecycle=durable&threadId=${threadId}`);
  assert.deepEqual(saved.requests.map(({ answer }) => answer), [null]);
  assert.deepEqual((await snapshot(f, `${root}/history?threadId=${threadId}`)).history, []);
  const window = JSON.stringify(conversationId(webConversation(account, threadId)));
  assert.deepEqual(await conversationMemory(f.pool).history(window), []);
}

export async function observeAutomaticWrites(pool) {
  const tables = ['private_reminders', 'reminder_follow_up', 'preferences', 'preference_turns', 'documents', 'folders', 'chunks',
    'chunk_vectors', 'chunk_embeddings', 'console_travel_bindings', 'travel_tasks', 'travel_task_steps', 'travel_task_attempts',
    'travel_task_drafts', 'travel_resume_events', 'travel_review_events', 'travel_sandbox_tickets', 'mcp_calls'];
  // Row triggers in the disposable database observe writes across both the Node and knowledge-worker connections.
  await pool.query(`CREATE TABLE consultation_test_writes (relation text NOT NULL, operation text NOT NULL);
    CREATE FUNCTION track_consultation_write() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO consultation_test_writes VALUES (TG_TABLE_NAME, TG_OP);
      RETURN NULL;
    END;
    $$;
    ${tables.map(table => `CREATE TRIGGER observe_consultation_write AFTER INSERT OR UPDATE OR DELETE ON ${table}
      FOR EACH ROW EXECUTE FUNCTION track_consultation_write();`).join('\n')}`);
  return async () => (await pool.query('SELECT relation, operation FROM consultation_test_writes ORDER BY relation, operation')).rows;
}
