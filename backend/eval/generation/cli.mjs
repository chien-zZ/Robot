import { parseArgs } from 'node:util';
import { runGeneration } from './run.mjs';

export function options(args) {
  const flag = { type: 'boolean' };
  const { values, tokens } = parseArgs({
    args, tokens: true,
    options: { 'held-out': flag, negative: flag, live: flag, budget: { type: 'string' } },
  });
  const names = tokens.filter(token => token.kind === 'option').map(token => token.name);
  if (new Set(names).size !== names.length) throw Error('重复参数');
  if (values.budget !== undefined && !/^[1-9]\d*$/u.test(values.budget)) throw Error('预算应为正整数');
  return {
    split: values['held-out'] ? 'held-out' : 'development',
    negative: values.negative,
    live: values.live,
    budget: values.budget === undefined ? undefined : Number(values.budget),
  };
}

if (import.meta.main) {
  try {
    const report = await runGeneration(options(process.argv.slice(2)));
    console.log(JSON.stringify(report, null, 2));
    if (report.summary.invalid) process.exitCode = 1;
  } catch {
    console.error('未能运行生成评测，请检查参数、当前 HTTPS 生成候选和本地配置。');
    process.exitCode = 2;
  }
}
