import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createHandler, responder, validate } from './reply.mjs';
import { startQQ } from './qq.mjs';

const atRoot = name => fileURLToPath(new URL('../' + name, import.meta.url));
if (existsSync(atRoot('.env'))) process.loadEnvFile(atRoot('.env'));
const args = process.argv.slice(2);
const channel = args[0] ?? '--check';
try {
  if (!['--check', 'qq', 'wechat', 'both'].includes(channel) || args.slice(1).some(x => x !== '--ids')) {
    throw Error('用法：node main.mjs --check | qq | wechat | both [--ids]');
  }
  const configPath = atRoot('bot.local.json');
  const config = validate(JSON.parse(readFileSync(existsSync(configPath) ? configPath : atRoot('bot.example.json'), 'utf8').replace(/^\uFEFF/, '')));
  if (channel === '--check') {
    responder(config);
    for (const platform of ['qq', 'wechat']) {
      console.log(`${platform} 配置：${config[platform].friends.length} 个好友，${config[platform].groups.length} 个群`);
    }
    console.log(`回复模式：${config.reply.mode}。配置检查完成。`);
  } else {
    if (channel !== 'qq' && process.env.WECHAT_MANAGED === '1') throw Error('微信回复已由管理后台接管，请打开管理后台配置');
    const listIds = args.includes('--ids');
    const answer = listIds ? undefined : responder(config);
    mkdirSync(atRoot('.bot-state'), { recursive: true });
    const handle = createHandler(config, atRoot('.bot-state/messages.sqlite3'),
      (text, current, history, instructions) => answer(text, history, instructions), listIds);
    if (channel !== 'wechat') await startQQ(handle);
    if (channel !== 'qq') await (await import('./wechat.mjs')).startWechat(handle, { database: atRoot('.bot-state/messages.sqlite3'), listIds });
  }
} catch (error) {
  console.error('启动失败', error.message);
  process.exit(1);
}
