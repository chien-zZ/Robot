import { traced } from './agent-trace.mjs';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { responder } from './reply.mjs';
import { problem } from './http-errors.mjs';

function seal(key, value) {
  if (!value) return '';
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64');
}

function unseal(key, value) {
  if (!value) return '';
  const bytes = Buffer.from(value, 'base64');
  const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
  cipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString();
}

function urlFor(value) {
  let url;
  try { url = new URL(value); } catch { throw problem(422, '请输入完整的模型基础地址'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw problem(422, '模型地址应为 HTTP 或 HTTPS 基础路径');
  }
  return url.href.replace(/\/+$/, '');
}

export class ConsoleStore {
  constructor(pool, key, legacy, knowledge) {
    this.pool = pool;
    this.key = key;
    this.legacy = legacy;
    this.knowledge = knowledge;
  }

  async binding(slot) {
    const result = await this.pool.query('SELECT account, enabled FROM console_robots WHERE slot=$1', [slot]);
    return result.rows[0] ?? { account: '', enabled: false };
  }

  async initialize(firstSlot) {
    if (!this.legacy?.account || !firstSlot) return;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT pg_advisory_xact_lock(hashtext('console-bootstrap'))");
      const first = await client.query('SELECT 1 FROM console_robots LIMIT 1');
      if (!first.rowCount) {
        const { account, qq, reply, environment = {} } = this.legacy;
        await client.query('INSERT INTO console_robots VALUES ($1,$2,false)', [firstSlot, account]);
        for (const kind of ['friends', 'groups']) {
          await client.query('INSERT INTO console_grants SELECT $1,$2,unnest($3::text[]) ON CONFLICT DO NOTHING', [account, kind, qq[kind]]);
        }
        if (reply) {
          const settings = { mode: reply.mode, text: reply.text || '收到你的消息了。', model: environment.LLM_MODEL || '',
            base: environment.LLM_BASE_URL || '', secret: seal(this.key, environment.LLM_API_KEY) };
          await client.query('UPDATE console_model SET settings=$1,revision=1 WHERE revision=0', [settings]);
        }
      }
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }

  async authorize(slot, account) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [slot]);
      const { rows } = await client.query('SELECT account,enabled FROM console_robots WHERE slot=$1', [slot]);
      if (rows[0]?.enabled && rows[0].account !== account) throw problem(409, '请先暂停原账号的回复授权');
      await client.query('DELETE FROM console_robots WHERE account=$1 AND slot<>$2 AND NOT enabled', [account, slot]);
      await client.query(
        'INSERT INTO console_robots VALUES ($1,$2,true) ON CONFLICT (slot) DO UPDATE SET account=$2, enabled=true',
        [slot, account],
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      if (error.code === '23505') throw problem(409, '请先暂停此 QQ 在其他实例上的回复授权');
      throw error;
    } finally { client.release(); }
  }

  async pause(slot, account) {
    const result = await this.pool.query('UPDATE console_robots SET enabled=false WHERE slot=$1 AND account=$2', [slot, account]);
    if (!result.rowCount) throw problem(409, '账号已变更，请刷新');
  }

  async forgetBinding(slot) {
    await this.pool.query('DELETE FROM console_robots WHERE slot=$1', [slot]);
  }

  async grants(account, kind) {
    const result = await this.pool.query('SELECT target FROM console_grants WHERE account=$1 AND kind=$2', [account, kind]);
    return new Set(result.rows.map(row => row.target));
  }

  async toggle(account, kind, target, enabled) {
    const sql = enabled ? 'INSERT INTO console_grants VALUES ($1,$2,$3) ON CONFLICT DO NOTHING'
      : 'DELETE FROM console_grants WHERE account=$1 AND kind=$2 AND target=$3';
    await this.pool.query(sql, [account, kind, target]);
  }

  async allowed(slot, event) {
    const kind = event.kind === 'friend' ? 'friends' : 'groups';
    const sql = 'SELECT 1 FROM console_robots r JOIN console_grants g USING(account) '
      + 'WHERE r.slot=$1 AND r.enabled AND r.account=$2 AND g.kind=$3 AND g.target=$4';
    return (await this.pool.query(sql, [slot, event.account, kind, event.chat])).rowCount > 0;
  }

  async model() {
    const result = await this.pool.query('SELECT revision,settings FROM console_model WHERE singleton');
    const { revision, settings } = result.rows[0];
    return { systemPrompt: '', ...settings, revision };
  }

  publicModel({ secret, ...settings }) {
    return { ...settings, hasKey: Boolean(secret) };
  }

  answer(settings, text, ...args) {
    return responder({ reply: settings }, {
      LLM_BASE_URL: settings.base, LLM_MODEL: settings.model, LLM_API_KEY: unseal(this.key, settings.secret),
      knowledge: this.knowledge,
    })(text, ...args);
  }

  async configure(input, save) {
    const previous = await this.model();
    if (input.revision !== previous.revision) throw problem(409, '设置已被更新，请刷新后重试');
    if (!['fixed', 'model', 'knowledge'].includes(input.mode)) throw problem(422, '请选择回复模式');
    if (typeof input.text !== 'string' || !input.text.trim() || input.text.length > 1500) throw problem(422, '固定回复需为 1–1500 字');
    const next = { ...previous, mode: input.mode, text: input.text.trim() };
    delete next.revision;
    if (input.mode !== 'fixed' || !save) {
      if (Object.hasOwn(input, 'systemPrompt')) {
        if (typeof input.systemPrompt !== 'string' || input.systemPrompt.length > 2000 || input.systemPrompt.includes('\0')) {
          throw problem(422, '系统提示词需要填写有效文本，最多 2000 字');
        }
        next.systemPrompt = input.systemPrompt.trim();
      }
      next.base = urlFor(input.base);
      if (input.apiKey != null && typeof input.apiKey !== 'string') throw problem(422, 'API Key 需要填写文本');
      next.model = typeof input.model === 'string' ? input.model.trim() : '';
      if (!next.model || next.model.length > 160) throw problem(422, '请输入有效的模型名称');
      if (previous.secret && next.base !== previous.base && !input.apiKey) throw problem(422, '更换基础地址后请重新输入 API Key');
      if (input.apiKey) next.secret = seal(this.key, input.apiKey);
      try {
        await traced('console', 'console', null, () =>
          this.answer({ ...next, mode: 'model' }, '连接测试，请回复 OK', [], undefined, { purpose: 'connection_test' }));
      }
      catch { throw problem(502, '模型连接测试失败，请检查地址、模型名称和 API Key'); }
    }
    if (save) {
      const result = await this.pool.query('UPDATE console_model SET settings=$1,revision=revision+1 WHERE revision=$2', [next, previous.revision]);
      if (!result.rowCount) throw problem(409, '设置已被更新，请刷新后重试');
    }
    return this.publicModel({ ...next, revision: previous.revision + Number(save) });
  }
}
