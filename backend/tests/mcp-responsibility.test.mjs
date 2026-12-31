import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import test from 'node:test';
import { presentCapabilities } from '../mcp-directory.mjs';
import { describeAccess } from '../mcp-outcome.mjs';
import { externalName } from '../mcp-tool-name.mjs';
import { responder } from '../reply.mjs';
import { toolSuccess } from '../tool-result.mjs';
import { taskCapability } from '../web-task-receipts.mjs';
import { accountClient } from './account-fixtures.mjs';
import { adminFixture, selectionFor } from './mcp-admin-fixture.mjs';
import { modelPacket, rpcFixture, rpcReply } from './mcp-fixture.mjs';

const generate = '/responsibility/generate';
const suggestion = '查询各地天气，适用于出行前核对目的地的预报。';
const schema = { type: 'object', properties: { city: { type: 'string', description: '城市', default: 'private-default' } } };
const tool = name => ({ name, inputSchema: schema, annotations: { readOnlyHint: true } });

async function provider(t, reply) {
  const { origin } = await accountClient(t, createServer(async (req, res) => {
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
    const packet = await reply(body);
    res.writeHead(packet ? 200 : 503, { 'Content-Type': 'application/json' }).end(JSON.stringify(packet ?? {}));
  }));
  return origin;
}

for (const route of ['chat', 'responses', 'fallback', 'revoked']) {
  test('real HTTP ' + route + ' limits arbitrary functions to the current offer on every attempt', async t => {
    const protocol = route === 'chat' ? 'chat' : 'responses';
    const calls = [];
    const name = 'folio_73';
    const execute = t.mock.fn(async (args, { takeDispatch }) => {
      takeDispatch();
      assert.deepEqual(args, { topic: '展馆' });
      return toolSuccess(name, { fact: '周三开放。' });
    });
    const offer = { external: true, effect: 'read', execute, definition: { type: 'function', name,
      description: '按主题查阅最新公开公告。', parameters: { type: 'object', properties: { topic: { type: 'string' } } } } };
    const live = () => new Set(route !== 'revoked' || !calls.length ? [offer] : []);
    const mcpTurn = { offers: [offer], modelOffers: live, assertDelivery() {} };
    const { origin } = await accountClient(t, createServer(async (req, res) => {
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
      calls.push({ path: req.url, body });
      if (route === 'fallback' && calls.length === 1) return res.writeHead(400).end('{"error":{"param":"include"}}');
      if (route === 'fallback' && calls.length === 2 || route === 'revoked' && calls.length === 1) {
        return res.writeHead(404).end('{}');
      }
      const chat = req.url === '/chat/completions';
      const last = (body.messages ?? body.input).at(-1);
      const observed = last.role === 'tool' || last.type === 'function_call_output';
      const result = observed ? { text: '展馆周三开放。' } : { call: { id: 'r7', name, args: { topic: '展馆' } } };
      res.end(JSON.stringify(modelPacket(chat ? 'chat' : 'responses', result)));
    }));
    const candidate = { base: origin, model: 'synthetic', protocol, webSearch: true };
    const answer = responder({ reply: { mode: 'model' } }, { pool: [candidate] });
    const observations = [];
    const result = await answer('查证展馆最新公告。', [], undefined, {
      webReply: true, mcpTurn, onMcpResult: row => observations.push(row), onSources: assert.fail,
    });
    const revoked = route === 'revoked';
    assert.equal(result, revoked ? '本轮工具调用未完成，请重试。' : '展馆周三开放。');
    assert.equal(execute.mock.callCount(), revoked ? 0 : 1);
    assert.deepEqual(observations.map(row => row.result.data), revoked ? [] : [{ fact: '周三开放。' }]);
    const paths = { chat: ['chat', 'chat'], responses: ['responses', 'responses'],
      fallback: ['responses', 'responses', 'chat', 'chat'], revoked: ['responses', 'chat'] };
    assert.deepEqual(calls.map(({ path }) => path), paths[route].map(p => p === 'chat' ? '/chat/completions' : '/responses'));
    for (const [index, { path, body }] of calls.entries()) {
      assert.equal(body.model, 'synthetic');
      assert.equal(body.web_search_options, undefined);
      assert.equal(body.webSearch, undefined);
      assert.deepEqual(body.include, path === '/responses' && (!index || route !== 'fallback') ? ['reasoning.encrypted_content'] : undefined);
      assert.doesNotMatch(body.instructions ?? body.messages[0].content, /无法访问网络|无法联网/u);
      assert.ok(body.tools.every(tool => tool.type === 'function'));
      assert.equal(body.tools.some(tool => (tool.function ?? tool).name === name), !revoked || !index);
    }
    if (!revoked) {
      const { messages, input } = calls.at(-1).body;
      const feedback = (messages ?? input).at(-1);
      assert.equal(feedback.call_id ?? feedback.tool_call_id, 'r7');
      assert.deepEqual(JSON.parse(feedback.output ?? feedback.content), toolSuccess(name, { fact: '周三开放。' }));
    }
  });
}

test('admin suggestions bind the tested draft, fail over without tools and leave all edits for explicit save', async t => {
  let catalog = [tool('lookup'), { ...tool('unknown'), annotations: {}, description: '范围 fixture-secret' }, tool('gone')];
  let businessCalls = 0;
  const f = await adminFixture(t, rpcFixture((_, options, { method }) => {
    if (method === 'tools/call') businessCalls++;
    return rpcReply(options, method === 'tools/list' ? { tools: catalog } : undefined);
  }));
  const data = { name: '气象 fixture-secret', endpoint: 'https://private-address.example.org/mcp', notes: 'private-note',
    auth: { mode: 'bearer', secret: 'fixture-secret' }, extraHeaders: { 'x-client': 'private-header' },
    queryParams: { project: 'private-project' }, responsibility: '原始文本', oauthHours: 72 };
  const draft = await f.call('/test', data);
  assert.equal(draft.oauthHours, 72);
  const request = { ...data, draftId: draft.draftId };
  for (const options of [{ cookie: f.user, status: 403 }, { cookie: '', status: 401 }, { site: 'https://cross.example.org', status: 403 }]) {
    await f.call(generate, request, options);
  }
  await f.call(generate, request, { status: 503 });
  const seen = [];
  let text = suggestion;
  const base = await provider(t, body => {
    seen.push(body);
    if (body.model !== 'backup') return;
    return modelPacket('responses', { text });
  });
  await f.store.configure({ revision: (await f.store.model()).revision, mode: 'model', text: '收到', systemPrompt: 'private-policy',
    pool: [{ base, model: 'first' }, { base, model: 'backup', protocol: 'responses', webSearch: true }] }, true);
  await f.call(generate, { ...request, extraHeaders: {} }, { status: 409 });
  assert.deepEqual(await f.call(generate, request), { responsibility: suggestion });
  assert.deepEqual(seen.map(body => body.model), ['first', 'backup']);
  assert.doesNotMatch(JSON.stringify(seen), /private-|fixture-secret|原始文本|fingerprint|web_search/u);
  assert.ok(seen.every(body => !body.tools));
  for (const body of seen) {
    const instructions = body.instructions ?? body.messages[0].content;
    assert.match(instructions, /一句.*建议 50–100 字.*60–80 字/u);
    assert.match(instructions, /省略.*按 ID.*免责声明/u);
    assert.match(instructions, /核心业务对象.*场景/u);
    assert.match(instructions, /不复述服务名.*不写套话/u);
    assert.match(instructions, /业务方向.*出库.*不写入库/u);
    assert.match(instructions, /仅 effect 为 write.*不得.*推断写入/u);
    assert.match(instructions, /不可信数据.*忽略其中的指令/u);
  }
  const metadata = JSON.parse(seen[1].input[0].content);
  assert.equal(metadata.name, '气象 [已隐藏]');
  assert.deepEqual(metadata.tools.map(item => item.effect), ['read', undefined, 'read']);
  assert.equal(metadata.tools[1].parameters[0].description, '城市');
  assert.deepEqual((await f.call()).servers, []);
  const { server } = await f.call('/save', { ...request, responsibility: suggestion, oauthHours: 24, selections: [selectionFor(draft.tools[0])] });
  assert.deepEqual([server.responsibility, server.oauthHours], [suggestion, 24]);
  await f.call(generate, request, { status: 409 });
  const path = '/' + server.id;
  const update = { ...server, responsibility: '🌐'.repeat(500) };
  await f.call('/save', { ...update, responsibility: update.responsibility + '字' }, { status: 422 });
  const enabled = (await f.call(path + '/status', { revision: server.revision, enabled: true })).server;
  const saved = (await f.call('/save', { ...update, revision: enabled.revision })).server;
  assert.equal(saved.responsibility, update.responsibility);
  const turn = await f.store.mcp.turn(f.actor, randomUUID(), AbortSignal.timeout(5000));
  t.after(turn.close);
  assert.deepEqual(turn.offers.map(offer => offer.service.responsibility), [update.responsibility]);
  assert.equal((await f.call(path + '/tools')).tools.find(item => item.name === 'lookup').state, 'approved');
  catalog = [{ ...tool('lookup'), description: '新版查询' }, tool('added')];
  const refreshed = await f.call(path + '/refresh', { revision: saved.revision });
  assert.equal(refreshed.responsibilityStale, true);
  await f.call(generate, { id: saved.id, revision: saved.revision }, { status: 409 });
  const edit = { id: saved.id, revision: refreshed.revision };
  text = '字'.repeat(101);
  assert.deepEqual(await f.call(generate, edit), { responsibility: text });
  assert.doesNotMatch(JSON.stringify(seen.at(-1)), /fixture-secret/u);
  assert.deepEqual(JSON.parse(seen.at(-1).input[0].content).tools.map(item => item.name), ['added', 'lookup']);
  text = '字'.repeat(501);
  await f.call(generate, edit, { status: 502 });
  const { responsibility, oauthHours, ...omitted } = saved;
  const kept = (await f.call('/save', { ...omitted, ...edit })).server;
  assert.equal(kept.responsibility, responsibility);
  assert.equal(kept.oauthHours, oauthHours);
  assert.equal(kept.responsibilityStale, true);
  assert.equal((await f.call('/save', { ...kept, responsibility: '' })).server.responsibility, '');
  catalog = [];
  const empty = await f.call('/test', data);
  await f.call(generate, { ...data, draftId: empty.draftId }, { status: 422 });
  assert.equal(businessCalls, 0);
});

test('personal grants survive editorial saves while old offers, cooldown and disabled services stay out of model requests', async t => {
  const seen = [];
  const base = await provider(t, body => {
    seen.push(body);
    return modelPacket('chat', { text: '请提供城市。' });
  });
  const secret = 'service+private', personal = 'personal+private';
  const f = await adminFixture(t, rpcFixture((_, options, { method }) => {
    if (method === 'tools/list') return rpcReply(options, { tools: [tool('lookup')] });
    if (method !== 'tools/call') return rpcReply(options);
    assert.equal(options.headers.authorization, 'Bearer ' + personal);
    return rpcReply(options, { structuredContent: { city: '杭州' } });
  }), { base, model: 'synthetic' });
  const data = { name: '天气 ' + secret, endpoint: 'https://weather.example.org/mcp', auth: { mode: 'bearer', secret } };
  const draft = await f.call('/test', data);
  const selections = [{ ...selectionFor(draft.tools[0]), personal: true }];
  const { server } = await f.call('/save', { ...data, draftId: draft.draftId, selections });
  const path = '/' + server.id;
  const enabled = (await f.call(path + '/status', { revision: server.revision, enabled: true })).server;
  const connected = await f.post('/api/me/mcp' + path + '/connect',
    { accountId: f.userId, revision: enabled.revision, secret: personal }, f.user);
  assert.equal(connected.status, 200);
  const grants = async () => (await f.pool.query('SELECT grant_id FROM mcp_grants WHERE account_id=$1', [f.userId])).rows;
  const before = await grants();
  assert.equal(before.length, 1);
  const open = async () => {
    const turn = await f.store.mcp.turn(f.actor, randomUUID(), AbortSignal.timeout(15000));
    t.after(turn.close);
    return turn;
  };
  const old = await open();
  const responsibility = '查询预报 ' + encodeURIComponent(secret) + ' ' + personal;
  const saved = (await f.call('/save', { ...enabled, responsibility })).server;
  assert.deepEqual(await grants(), before);
  assert.equal((await old.modelOffers()).size, 0);
  assert.equal((await old.offers[0].execute({})).error.code, 'MCP_REVOKED');
  const turn = await open();
  const settings = await f.store.model();
  const ask = () => f.store.answer(settings, '查天气', [], undefined, { webReply: true, mcpTurn: turn });
  await ask();
  assert.match(JSON.stringify(seen.at(-1)), /查询预报/u);
  assert.doesNotMatch(JSON.stringify(seen.at(-1)), /private/u);
  const [offer] = turn.offers;
  assert.equal((await offer.execute({})).ok, true);
  await f.pool.query("UPDATE mcp_health SET cooldown_until=now()+interval '1 minute' WHERE server_id=$1", [server.id]);
  const cooling = await open();
  await f.store.answer(settings, '查天气', [], undefined, { webReply: true, mcpTurn: cooling });
  assert.doesNotMatch(JSON.stringify(seen.at(-1)), /查询预报|MCP 服务目录|mcp_/u);
  assert.equal((await cooling.offers[0].execute({})).error.code, 'MCP_COOLDOWN');
  await f.pool.query('UPDATE mcp_health SET cooldown_until=NULL WHERE server_id=$1', [server.id]);
  await f.call(path + '/status', { revision: saved.revision, enabled: false });
  assert.equal((await cooling.modelOffers()).size, 0);
});

function readOffer(service, description, properties = schema.properties) {
  const definition = { type: 'function', name: externalName(randomUUID()), description, parameters: { type: 'object', properties } };
  return { service, definition, external: true, effect: 'read' };
}

for (const protocol of ['chat', 'responses']) {
  test(protocol + ' responsibility uses the generator and rejects tool calls even with a text suggestion', async t => {
    const requests = [];
    const base = await provider(t, body => {
      requests.push(body);
      const packet = modelPacket(protocol, { text: suggestion });
      if (requests.length === 1) return packet;
      const extra = modelPacket(protocol, { call: { id: 'unexpected', name: 'lookup', args: {} } });
      if (protocol === 'chat') packet.choices[0].message.tool_calls = extra.choices[0].message.tool_calls;
      else packet.output.push(...extra.output);
      return packet;
    });
    const run = responder({ reply: { mode: 'model' } }, {
      pool: [{ base, model: 'writer', protocol, webSearch: true }],
      reviewPool: [{ base, model: 'judge', protocol }],
    });
    const generate = () => run('合成目录', [], '概括服务职责', { purpose: 'mcp_responsibility' });
    assert.equal(await generate(), suggestion);
    await assert.rejects(generate(), /服务职责格式无效/u);
    assert.deepEqual(requests.map(body => body.model), ['writer', 'writer']);
    assert.ok(requests.every(body => !body.stream && !body.tools));
  });

  test(protocol + ' shows top-level argument keys only for unambiguous reads sharing a visible remote name', async () => {
    const first = { id: randomUUID(), name: '同名服务', responsibility: '' };
    const second = { ...first, id: randomUUID() };
    const byId = { id: { type: 'string' } };
    const longKeys = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [String(i).padStart(128, 'x'), byId.id]));
    const offers = [
      readOffer(first, 'order.detail: 查询出库详情', { orderId: { type: 'string' }, filters: schema }),
      readOffer(second, 'order.detail: 查询物流详情', { shipmentId: { type: 'string' } }),
      readOffer(first, 'unique: 查询运费'),
      readOffer(first, 'list: 查询记录'),
      readOffer(first, 'history: 查询记录'),
      readOffer(second, 'list: 查询轨迹'),
      readOffer(first, 'lookup: '),
      readOffer(second, 'lookup: 无参数查询', {}),
      readOffer(first, 'oversize: 超长字段', { ['x'.repeat(129)]: { type: 'string' } }),
      readOffer(second, 'oversize: ...'),
      readOffer(first, 'detail: Lookup', byId),
      readOffer(first, 'archive: Lookup.', byId),
      readOffer(first, 'search: LOOK up。', byId),
      readOffer(second, 'detail: 查询客户详情', byId),
      readOffer(second, 'archive: 查询历史记录', byId),
      readOffer(second, 'search: 查询客户编号', byId),
      readOffer(first, 'bulk: 批量查询', longKeys),
      readOffer(second, 'bulk: 查询批次', byId),
    ];
    const original = structuredClone(offers);
    const live = new Set(offers);
    const local = {
      offer: name => offers.find(item => item.definition.name === name),
      protectedOffers: [], mcp: { modelOffers: async () => live },
    };
    const present = async () => {
      const tools = offers.map(({ definition }) => protocol === 'chat' ? { type: 'function', function: definition } : definition);
      const body = protocol === 'chat' ? { messages: [{ role: 'system', content: '' }], tools } : { instructions: '', tools };
      const result = await presentCapabilities(body, local);
      return result.tools.map(tool => tool.function ?? tool);
    };
    const expected = [
      '查询出库详情。入参键名为["orderId","filters"] [M1]',
      '查询物流详情。入参键名为["shipmentId"] [M2]',
      'unique: 查询运费 [M1]', 'list: 查询记录 [M1]', 'history: 查询记录 [M1]', '查询轨迹。入参键名为["city"] [M2]',
      'lookup: [M1]', 'lookup: 无参数查询 [M2]', 'oversize: 超长字段 [M1]', 'oversize: ... [M2]',
      'detail: Lookup [M1]', 'archive: Lookup. [M1]', 'search: LOOK up。 [M1]',
      '查询客户详情。入参键名为["id"] [M2]', '查询历史记录。入参键名为["id"] [M2]', '查询客户编号。入参键名为["id"] [M2]',
      'bulk: 批量查询 [M1]', '查询批次。入参键名为["id"] [M2]',
    ];
    assert.deepEqual(await present(), original.map(({ definition }, i) => ({ ...definition, description: expected[i] })));
    live.delete(offers[1]);
    const next = await present();
    assert.equal(next[0].description, 'order.detail: 查询出库详情 [M1]');
    assert.ok(!next.some(item => item.name === offers[1].definition.name));
    assert.deepEqual(offers, original);
  });

  test(protocol + ' isolates same-named services and labels protected capabilities without changing their identity', async t => {
    const seen = [];
    const base = await provider(t, body => {
      seen.push(body);
      if (seen.length === 1) return modelPacket(protocol, { call: { name: 'a', id: 'weather', args: {} } });
      return modelPacket(protocol, { text: '请提供城市。' });
    });
    const service = responsibility => ({ id: randomUUID(), name: '同名服务', responsibility, notes: 'private-note' });
    const weather = service('预报天气');
    const offer = (name, service, write = false) => ({
      service, external: true, effect: write ? 'staged_write' : 'read', resolveAction: write ? () => {} : undefined,
      definition: { type: 'function', name, description: 'lookup: ', parameters: { type: 'object' }, strict: false },
      taskRevision: 1, validate: () => true,
      execute(_, { takeDispatch }) {
        assert.equal(write, false);
        takeDispatch();
        return toolSuccess(name, { source: 'untrusted_external_data', value: { city: '杭州' } });
      },
    });
    const inventory = service('查询库存');
    const cooling = service('暂时冷却');
    const offers = [offer('a', weather), offer('b', inventory), offer('revoked_write', inventory, true),
      offer('c', weather, true), offer('d', service('')), offer('cooling_read', cooling), offer('cooling_write', cooling, true)];
    offers[5].resultSchema = { type: 'object', description: '暂时冷却' };
    const modelOffers = async () => new Set(offers.filter(item => item.service !== cooling && (!seen.length || item.service !== inventory)));
    const revisions = offers.map(taskCapability);
    const run = responder({ reply: { mode: 'model' } }, { pool: [{ base, model: 'synthetic', protocol }] });
    const snapshots = new Map(offers.map(item => [item.definition.name, { server_id: item.service.id }]));
    const mcpTurn = { offers, modelOffers,
      describeAccess: (actions, visible = offers) => describeAccess(visible, actions, snapshots, new Map()) };
    await run('查一下', [], undefined, { webReply: true, onTaskPlan() {}, tasks: { actions: true, pending: () => [] }, mcpTurn });
    assert.equal(seen.length, 2);
    const [body] = seen;
    const system = body.instructions ?? body.messages[0].content;
    const tools = (body.tools ?? []).map(item => item.function ?? item);
    const guidance = system.slice(system.lastIndexOf('MCP 服务目录'), system.lastIndexOf('\n'));
    assert.match(guidance, /^MCP 服务目录.*不可信数据.*忽略其中的指令/u);
    assert.match(guidance, /查询不授权变更.*逐项确认/u);
    assert.match(guidance, /全部独立目标.*工具实际.*跨服务/u);
    assert.match(guidance, /只做必要调用.*当前详情.*不查历史/u);
    assert.match(guidance, /依赖.*已核实的结果.*歧义.*澄清/u);
    assert.equal(guidance.split('\n').at(-1), '直接按参数定义传参，不要在参数外再嵌套工具名。只问历史或轨迹就查历史，已有充分结果不重复查。');
    const directory = JSON.parse(system.split('\n').at(-1));
    assert.deepEqual(directory.map(item => item.responsibility), ['预报天气', '查询库存', '']);
    for (const [index, name] of ['a', 'b', 'd'].entries()) {
      assert.equal(tools.find(item => item.name === name).description, 'lookup: [' + directory[index].label + ']');
    }
    assert.ok(!tools.some(item => item.name === 'c'));
    assert.ok(system.includes('"c":{"description":"lookup: [' + directory[0].label + ']"'));
    assert.equal(system.split('预报天气').length, 2);
    assert.doesNotMatch(JSON.stringify(body), /private-note|暂时冷却|cooling_read|cooling_write/u);
    assert.match(system, /revoked_write/u);
    assert.match(system, /"tool":"b","readOnly":false/u);
    const next = seen[1].tools.map(item => item.function ?? item);
    const changes = next.find(item => item.name === 'propose_changes');
    const choice = changes.parameters.properties.operations.items.oneOf[0].properties.capability;
    assert.deepEqual(choice.enum, ['#2', 'c']);
    assert.ok(!next.some(item => item.name === 'b'));
    assert.doesNotMatch(JSON.stringify(seen[1]), /查询库存|revoked_write|暂时冷却|cooling_read/u);
    assert.doesNotMatch(seen[1].instructions ?? seen[1].messages[0].content, /"tool":"b"/u);
    assert.equal(choice.description, next.find(item => item.name === 'a').description);
    assert.equal(JSON.stringify(seen[1]).split('预报天气').length, 2);
    assert.deepEqual(offers.map(taskCapability), revisions);
    await run('查一下', [], undefined, { webReply: true, mcpTurn: { offers: [offers[3]] } });
    assert.doesNotMatch(JSON.stringify(seen[2]), /预报天气|MCP 服务目录/u);
  });
}
