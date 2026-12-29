import { deliveryPacket } from './review-packets.mjs';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';

export function rpcReply(options, result, { statusCode = 200, sse = false, headers = {} } = {}) {
  const { method, id } = JSON.parse(options.data);
  if (method === 'initialize' && result === undefined) result = { protocolVersion: '2025-06-18' };
  if (method === 'notifications/initialized' && statusCode === 200) statusCode = 202;
  const json = JSON.stringify({ jsonrpc: '2.0', id, result });
  const chunks = sse ? [Buffer.from(': comment\r\n\r\ndata:'), Buffer.from(' ' + json + '\r\n\r\n')] : [Buffer.from(json)];
  return Object.assign(Readable.from(chunks), { statusCode, headers: {
    'content-type': sse ? 'text/event-stream' : 'application/json', ...headers,
  } });
}

export function rpcFixture(reply) {
  return {
    resolve: async () => [{ address: '93.184.215.14', family: 4 }],
    async send(url, options) {
      options.signal.throwIfAborted();
      await options.beforeSend(options.method, () => options.signal.throwIfAborted());
      return reply(url, options, JSON.parse(options.data));
    },
  };
}

export function modelPacket(protocol, { call, text = '' }) {
  if (protocol === 'chat') {
    const tool_calls = call && [{ id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }];
    return { choices: [{ message: { content: text, tool_calls }, finish_reason: call ? 'tool_calls' : 'stop' }] };
  }
  const output = call
    ? [{ type: 'function_call', id: 'item-' + call.id, call_id: call.id, name: call.name, arguments: JSON.stringify(call.args) }]
    : [{ type: 'message', content: [{ type: 'output_text', text }] }];
  return { status: 'completed', output };
}

export function weatherModel(protocol, body) {
  const tools = (body.tools ?? []).map(tool => tool.function ?? tool);
  const results = (body.input ?? body.messages).filter(item => item.type === 'function_call_output' || item.role === 'tool')
    .map(item => JSON.parse(item.output ?? item.content));
  if (!tools.length) {
    assert.match(JSON.stringify(body), /receipts/u);
    return modelPacket(protocol, { text: deliveryPacket(JSON.parse((body.input ?? body.messages).at(-1).content)) });
  }
  const selected = remote => tools.find(tool => tool.description?.startsWith(remote + ':')).name;
  if (!results.length) {
    assert.equal(tools.filter(tool => tool.name.startsWith('mcp_')).length, 3);
    return modelPacket(protocol, { call: { id: 'geocode', name: selected('geocode_location'), args: { name: 'Hangzhou', count: 1 } } });
  }
  const location = results[0].data.value.results[0];
  assert.equal(location.name, 'Hangzhou');
  if (results.length === 1) {
    return modelPacket(protocol, { call: { id: 'forecast', name: selected('get_weather_forecast'),
      args: { latitude: location.latitude, longitude: location.longitude, forecast_days: 1, current_weather: true } } });
  }
  const { current_weather: weather, timezone } = results[1].data.value;
  assert.equal(timezone, 'Asia/Shanghai');
  assert.ok(Number.isFinite(weather.temperature));
  return modelPacket(protocol, { text: `杭州当前气温 ${weather.temperature} °C。` });
}
