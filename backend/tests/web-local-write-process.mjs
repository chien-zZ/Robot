import { verdictText } from './review-packets.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import pg from 'pg';
import { consoleAccounts } from '../console-accounts.mjs';
import { chatServer } from '../console-api.mjs';
import { accountAuth } from '../console-auth.mjs';
import { makeFleet } from '../console-fleet.mjs';
import { responder } from '../reply.mjs';
import { packet } from './knowledge-handoff-fixture.mjs';

const base = 'https://local-write.invalid';
export const text = '提交合成材料';
export const dueAt = '2099-05-01T12:00:00+08:00';
export const question = `请在2099年5月1日中午12点提醒我${text}。`;

export function writeModel(store, mock, review = () => 'ALLOW', create = () => ({ text, dueAt })) {
  const fetchHttp = globalThis.fetch;
  const fetchModel = async (url, options) => {
    if (url !== `${base}/responses`) return fetchHttp(url, options);
    const request = JSON.parse(options.body);
    const input = request.input.at(-1).content;
    const offered = request.tools?.map(tool => tool.name) ?? [];
    const name = offered.find(tool => tool === 'create_reminder' || tool === 'cancel_reminder');
    if (name) {
      if (name === 'create_reminder') assert.equal(input, question);
      const args = name === 'create_reminder' ? create() : { code: input.match(/R-[\da-f-]{36}/u)?.[0] };
      return packet('responses', '', [{ id: 'reminder', name, args: JSON.stringify(args) }], { stream: request.stream === true });
    }
    const { draft } = JSON.parse(input);
    assert.ok(draft);
    return packet('responses', verdictText(await review(draft)), [], { stream: false });
  };
  if (mock) mock.method(globalThis, 'fetch', fetchModel);
  else globalThis.fetch = fetchModel;
  const pool = [{ id: 'synthetic', base, protocol: 'responses', model: 'scripted' }];
  store.answer = (reply, ...args) => responder({ reply }, { pool })(...args);
}

if (process.send && process.argv[2] === '--local-write-fault') {
  const [, , , database, gap] = process.argv;
  const pool = new pg.Pool({ ...JSON.parse(process.env.ECHO_TEST_POSTGRES), database });
  const store = { pool, model: () => ({ mode: 'model' }) };
  writeModel(store);
  const fleet = makeFleet([], '.', store);
  const { requests } = fleet.web.threads;
  const pause = () => {
    process.send({ gap });
    return new Promise(() => {});
  };
  if (gap === 'before') requests.completeSaved = pause;
  else {
    const { completeSaved } = requests;
    requests.completeSaved = async (...args) => {
      const db = args[4];
      const query = db.query.bind(db);
      db.query = async (...statement) => {
        if (statement[0] !== 'COMMIT') return query(...statement);
        await query(...statement);
        await pause();
      };
      await completeSaved(...args);
    };
  }
  const auth = accountAuth(consoleAccounts(pool));
  const server = chatServer({ store, channel: fleet.web, auth }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  process.send({ origin: `http://127.0.0.1:${server.address().port}` });
}
