import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { runSuite } from './run.mjs';
import { productionAdapters } from './production.mjs';

// Each invocation consumes only caller-provided, synthetic wire envelopes, in order.
async function main() {
  const string = { type: 'string' };
  const { values, positionals } = parseArgs({
    allowPositionals: true, options: { mode: string, protocol: string, packets: string, 'held-out': { type: 'boolean' } },
  });
  const [stage] = positionals;
  const mode = values.mode ?? 'off';
  if (positionals.length !== 1 || !['program', 'semantic', 'generation', 'end_to_end'].includes(stage)) throw Error('阶段无效');
  const packets = values.packets ? JSON.parse(readFileSync(values.packets, 'utf8')) : [];
  if (!Array.isArray(packets)) throw Error('请输入合成响应数组');
  const dispatch = async ({ purpose }) => {
    const next = packets.shift();
    if (!next || purpose !== next.purpose) throw Error('派发与记录不符');
    return next.response;
  };
  const adapters = productionAdapters({ dispatch, protocol: values.protocol });
  const split = values['held-out'] ? 'held-out' : 'development';
  const report = await runSuite({ stage, mode, split, adapters, control: 'injected-wire' });
  if (packets.length) throw Error('未消费全部合成响应');
  console.log(JSON.stringify(report, null, 2));
  if (report.summary.errors.n) process.exitCode = 1;
}

if (import.meta.main) main().catch(() => {
  console.error('无法重放，请核对阶段、模式、协议和合成响应。');
  process.exitCode = 2;
});
