import { deliveryPacket } from './review-packets.mjs';
import assert from 'node:assert/strict';
import { responder } from '../reply.mjs';
import { taskPlanName } from '../task-plan.mjs';
import { toolSuccess } from '../tool-result.mjs';
import { packet } from './knowledge-handoff-fixture.mjs';
import { registrations, setupActionStorage } from './web-action-test-adapters.mjs';
import { syntheticModel } from './web-knowledge-generalization-model.mjs';
import { fixture } from './web-lifecycle-fixture.mjs';
import { dueAt, question, text } from './web-local-write-process.mjs';

export const actionGoal = '将刚才查询到的样本标记更新为已检查。';
export const readGoal = '请查询本次验收的样本，并告诉我样本名称。';
export const lookup = 'read_f2_specimen';
export const write = 'label_specimen';
export const target = { specimen: 'private-f2-specimen-41', name: '北柜甲样' };
export const label = '已检查';
export const confirmed = '已更新获准样本的检查标记。';
export const reminderGoal = question;
export const reminderInput = { text, dueAt };

function graph(specimen) {
  return { mode: 'execute', goal: actionGoal, missing: [], steps: [{ id: 'mark', capability: write,
    goal: '更新已查询样本的检查标记', criterion: '只更新获准的标记', inputs: [], dependsOn: [], arguments: {
      specimen: { source: 'literal', value: specimen }, label: { source: 'literal', value: label },
    } }] };
}

function program(protocol, row, beforeReminderAudit) {
  let read;
  return { async respond(body) {
    const items = body.messages ?? body.input;
    const last = items.at(-1);
    const tools = (body.tools ?? []).map(item => (item.function ?? item).name).filter(Boolean);
    const send = (reply, name, args) => packet(protocol, reply, name ? [{ id: `f2-${name}`, name, args: JSON.stringify(args) }] : [],
      { stream: Boolean(body.stream) });
    const note = purpose => row.calls.push({ purpose, tools, offsetMs: performance.now() - row.startedMs });
    if (last.role === 'tool' || last.type === 'function_call_output') {
      note('answer');
      const result = JSON.parse(last.output ?? last.content);
      assert.deepEqual([result.tool, result.ok], [lookup, true]);
      assert.equal(last.tool_call_id ?? last.call_id, `f2-${lookup}`);
      read = result.data;
      row.lookupResults.push(read);
      return send(`查到样本：${read.name}。`);
    }
    if (tools.length) {
      note('answer');
      if (last.content === reminderGoal) {
        assert.ok(tools.includes('create_reminder'));
        assert.ok(!tools.includes(write));
        return send('', 'create_reminder', reminderInput);
      }
      if (last.content === readGoal) {
        assert.ok(tools.includes(lookup));
        return send('', lookup, {});
      }
      assert.equal(last.content, actionGoal);
      assert.ok(read && items.some(item => item.role === 'assistant' && item.content === `查到样本：${read.name}。`));
      assert.ok(tools.includes(taskPlanName));
      assert.ok(!tools.includes(write));
      assert.ok((body.instructions ?? items[0].content).includes(write));
      return send('', taskPlanName, graph(read.specimen));
    }
    const material = JSON.parse(last.content);
    if (material.executionRequest !== undefined) {
      note('task_intent');
      assert.equal(material.executionRequest, actionGoal);
      return send('EXECUTE');
    }
    if (material.draft !== undefined) {
      note('audit');
      await beforeReminderAudit?.(material.draft);
      return send(deliveryPacket(material));
    }
    note('tool_summary');
    assert.deepEqual(material.taskExecution.map(({ capability, status, data }) => [capability, status, data]),
      [[write, 'completed', { specimen: read.specimen, label }]]);
    return send(confirmed);
  } };
}

export async function reminderRows(pool) {
  return (await pool.query('SELECT code,text,due::float8 AS due,state FROM private_reminders ORDER BY code')).rows;
}

export async function actionWeb(t, row, reminder = false) {
  const fetchHttp = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url, options) => {
    assert.equal(new URL(url).hostname, '127.0.0.1');
    return fetchHttp(url, { ...options, redirect: 'error' });
  });
  const model = await syntheticModel(t, row.protocol);
  const f = await fixture(t, async (_directory, store, account) => {
    if (!reminder) {
      await setupActionStorage(store.pool, account);
      await store.pool.query(`CREATE TABLE synthetic_current_specimen (specimen text PRIMARY KEY, name text NOT NULL)`);
      await store.pool.query('INSERT INTO synthetic_current_specimen VALUES ($1,$2)', [target.specimen, target.name]);
      await store.pool.query("UPDATE action_grant SET evidence='f2-private-grant' WHERE tool=$1", [write]);
      const reader = { definition: { type: 'function', name: lookup, description: '读取当前验收样本。', strict: false,
        parameters: { type: 'object', properties: {}, additionalProperties: false } }, effect: 'read', available: () => true,
      async run() {
        const { rows: [data] } = await store.pool.query('SELECT specimen,name FROM synthetic_current_specimen');
        return toolSuccess(lookup, data);
      } };
      store.localToolRegistrations = [reader, ...registrations(store.pool, phase => {
        row.writeBoundaries.push({ phase, offsetMs: performance.now() - row.startedMs });
      })];
    }
    const settings = { base: model.base, protocol: row.protocol, model: 'uploaded-source-fixture' };
    store.answer = (reply, ...args) => responder({ reply }, settings)(...args);
  }, { databaseAuth: true });
  model.use(program(row.protocol, row, reminder ? async draft => {
    row.beforeReminderAudit = await reminderRows(f.pool);
    assert.deepEqual(row.beforeReminderAudit, []);
    assert.match(draft, /已创建提醒/u);
  } : undefined));
  row.migrations = (await f.pool.query('SELECT version_num FROM alembic_version ORDER BY version_num')).rows.map(r => r.version_num);
  assert.ok(row.migrations.length && row.migrations.every(version => typeof version === 'string' && version.trim()));
  return f;
}
