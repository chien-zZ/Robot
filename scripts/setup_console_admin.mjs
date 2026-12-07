import { stderr, stdin } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { passwordRule } from '../backend/account-password.mjs';
import { bootstrapFirstAdmin, normalizeAccountEmail } from '../backend/console-accounts.mjs';
import { createConsolePool, loadConsoleSettings } from '../backend/console-settings.mjs';

async function readCredentials() {
  let hidden = false;
  const output = new Writable({
    write(chunk, encoding, done) {
      if (hidden) done();
      else stderr.write(chunk, encoding, done);
    },
  });
  const input = createInterface({ input: stdin, output, terminal: true, historySize: 0 });
  const cancel = new AbortController();
  input.once('close', () => cancel.abort());
  input.once('SIGINT', () => input.close());
  const options = { signal: cancel.signal };
  try {
    const email = normalizeAccountEmail(await input.question('管理员邮箱：', options));
    if (!email) throw new TypeError('请输入有效的电子邮箱地址');
    hidden = true;
    stderr.write(`${passwordRule}\n`);
    const password = await askHidden(input, '管理员密码（输入不回显）：', options);
    const confirm = await askHidden(input, '再次输入密码：', options);
    if (password !== confirm) throw new TypeError('两次输入的密码不同');
    return { email, password };
  } finally {
    input.close();
  }
}

async function askHidden(input, prompt, options) {
  stderr.write(prompt);
  try {
    return await input.question('', options);
  } finally {
    stderr.write('\n');
  }
}

async function main() {
  if (process.argv.length !== 2 || !stdin.isTTY || !stderr.isTTY) {
    throw new TypeError('请在交互式终端运行 node scripts/setup_console_admin.mjs，无需传入参数');
  }
  const file = fileURLToPath(new URL('../.qq-console/settings.json', import.meta.url));
  const { settings } = loadConsoleSettings(file, {});
  const credentials = await readCredentials();
  const pool = createConsolePool(settings);
  try {
    if (await bootstrapFirstAdmin(pool, credentials)) {
      console.log('已创建首位管理员账号');
    } else {
      console.log('未创建账号：已有管理员，或邮箱已被现有账号使用');
    }
  } finally {
    await pool.end();
  }
}

try {
  await main();
} catch (error) {
  const canceled = error.name === 'AbortError';
  const validationMessage = error instanceof TypeError ? error.message : null;
  const message = canceled ? '已取消创建管理员' : validationMessage ?? '无法创建管理员，请检查管理台配置、数据库连接和迁移状态';
  console.error(message);
  process.exitCode = canceled ? 130 : 1;
}
