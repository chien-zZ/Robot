import { registerTraceSecrets, traced } from './agent-trace.mjs';
import { isDeepStrictEqual } from 'node:util';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { replyRules, responder } from './reply.mjs';
import { problem } from './http-errors.mjs';
import { normalizePool, normalizeReviewPool, poolCooldown, reviewPoolCooldown } from './model-pool.mjs';
import { probeCandidate } from './model-dispatch.mjs';
import { validEffort } from './model-reasoning.mjs';
import { agentPolicy, agentPolicyBounds, updateAgentPolicy } from './agent-policy.mjs';

const candidateIdFormat = /^[a-zA-Z0-9_-]{1,64}$/u;
const maxPoolSize = 10;

export function seal(key, value) {
  if (!value) return '';
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64');
}

export function unseal(key, value) {
  if (!value) return '';
  const bytes = Buffer.from(value, 'base64');
  const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
  cipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString();
}

function urlFor(value, invalid) {
  let url;
  try { url = new URL(value); } catch { throw invalid('base', '请输入完整的模型基础地址'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw invalid('base', '模型地址应为 HTTP 或 HTTPS 基础路径');
  }
  return url.href.replace(/\/+$/, '');
}

function isNbilityUrl(base) {
  try { return new URL(base).origin === 'https://api.nbility.ai'; }
  catch { return false; }
}

function validateSystemPrompt(input, target) {
  if (!Object.hasOwn(input, 'systemPrompt')) return;
  if (typeof input.systemPrompt !== 'string' || input.systemPrompt.length > 2000 || input.systemPrompt.includes('\0')) {
    throw problem(422, '系统提示词需要填写有效文本，最多 2000 字', { field: 'systemPrompt' });
  }
  target.systemPrompt = input.systemPrompt.trim();
}

function candidateLocation(raw, candidateIndex) {
  const id = raw?.id;
  if (typeof id === 'string' && candidateIdFormat.test(id)) return { candidateIndex, candidateId: id };
  return { candidateIndex };
}

function validateCandidate(raw, prevById, key, location = { candidateIndex: 0 }, seenIds, fieldName = 'pool') {
  const invalid = (name, message) => {
    const field = fieldName === 'reviewPool' ? (name === 'pool' ? fieldName : 'reviewPool.' + name) : name;
    return problem(422, message, { field, ...location });
  };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalid('pool', '候选模型格式无效');
  const id = typeof raw.id === 'string' && raw.id.trim()
    ? raw.id.trim()
    : `cand_${randomBytes(6).toString('hex')}`;
  if (!candidateIdFormat.test(id)) throw invalid('id', '候选模型编号格式无效');
  if (seenIds) {
    if (seenIds.has(id)) throw invalid('id', '候选模型编号重复');
    seenIds.add(id);
  }
  const prev = prevById.get(id);
  const base = urlFor(raw.base, invalid);
  const model = typeof raw.model === 'string' ? raw.model.trim() : '';
  if (!model || model.length > 160) throw invalid('model', '请输入有效的模型名称');
  if (raw.label != null && typeof raw.label !== 'string') throw invalid('label', '候选模型名称需要填写文本');
  const label = typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : model.slice(0, 60);
  if (label.length > 60) throw invalid('label', '候选模型备注最多 60 字');
  const nbility = isNbilityUrl(base);
  let protocol = raw.protocol;
  if (protocol === undefined || protocol === '') protocol = prev?.protocol ?? (nbility ? 'responses' : 'chat');
  if (!['chat', 'responses'].includes(protocol)) throw invalid('protocol', '协议仅支持 chat 或 responses');
  const reasoningEffort = raw.reasoningEffort === undefined ? 'none' : raw.reasoningEffort;
  if (!validEffort(reasoningEffort)) throw invalid('reasoningEffort', '请选择有效的推理强度');
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') throw invalid('enabled', '启用状态无效');
  if (raw.webSearch !== undefined && typeof raw.webSearch !== 'boolean') throw invalid('webSearch', '联网搜索状态无效');
  const searchDefault = protocol === prev?.protocol ? prev?.webSearch : nbility;
  const webSearch = fieldName === 'pool' && protocol === 'responses' && Boolean(raw.webSearch ?? searchDefault);
  const enabled = raw.enabled !== false;
  let ttftTimeoutMs;
  if (raw.ttftTimeoutMs !== undefined && raw.ttftTimeoutMs !== null && raw.ttftTimeoutMs !== '') {
    if (!['number', 'string'].includes(typeof raw.ttftTimeoutMs)) {
      throw invalid('ttftTimeoutMs', '首字超时需为 3000–120000 毫秒的整数');
    }
    const num = Number(raw.ttftTimeoutMs);
    if (!Number.isInteger(num) || num < 3000 || num > 120000) {
      throw invalid('ttftTimeoutMs', '首字超时需为 3000–120000 毫秒的整数');
    }
    ttftTimeoutMs = num;
  }
  if (raw.apiKey != null && typeof raw.apiKey !== 'string') throw invalid('apiKey', 'API Key 需要填写文本');
  const apiKey = raw.apiKey ?? '';
  if (/[\r\n\0]/u.test(apiKey) || apiKey.length > 512) throw invalid('apiKey', 'API Key 格式无效');
  const prevBase = prev?.base ? (() => { try { return urlFor(prev.base, invalid); } catch { return prev.base; } })() : '';
  if (prev?.secret && base !== prevBase && !apiKey) throw invalid('apiKey', '更换基础地址后请重新输入 API Key');
  const secret = apiKey ? seal(key, apiKey) : (prev?.secret || '');
  return {
    id, label, base, model, secret, protocol, webSearch, enabled, reasoningEffort,
    ...(ttftTimeoutMs !== undefined ? { ttftTimeoutMs } : {}),
  };
}

function mirrorPrimary(pool) {
  const primary = pool.find(item => item.enabled) ?? pool[0];
  return {
    base: primary?.base ?? '',
    model: primary?.model ?? '',
    secret: primary?.secret ?? '',
  };
}

function byId(pool) {
  return new Map(pool.map(item => [item.id, item]));
}

function validatePool(input, field, previous, key) {
  const items = input[field];
  if (!Array.isArray(items)) throw problem(422, '模型候选列表无效', { field });
  if (items.length > maxPoolSize) throw problem(422, `最多支持配置 ${maxPoolSize} 个候选模型`, { field });
  const seenIds = new Set();
  const pool = items.map((item, index) => validateCandidate(item, previous, key, candidateLocation(item, index), seenIds, field));
  if ((field === 'reviewPool' || input.mode !== 'fixed') && !pool.some(item => item.enabled)) {
    throw problem(422, '请至少启用一个候选模型', { field });
  }
  return pool;
}

function publicCandidate({ secret, apiKey, ...candidate }) {
  return { ...candidate, hasKey: Boolean(secret) };
}

function singleCandidate(input, previous) {
  const primary = previous.find(item => item.enabled) ?? previous[0];
  return {
    id: primary?.id ?? 'primary',
    label: input.label ?? primary?.label ?? '主模型',
    base: input.base,
    model: input.model,
    apiKey: input.apiKey,
    protocol: input.protocol,
    webSearch: input.webSearch,
    ttftTimeoutMs: input.ttftTimeoutMs,
    reasoningEffort: input.reasoningEffort,
    enabled: true,
  };
}

function probeWarnings(execution) {
  const warnings = {
    unsupported: '上游拒绝了推理设置。',
    mismatch: '上游报告的推理设置或用量与请求不一致。',
    unconfirmed: '上游未确认推理强度。',
  };
  const warning = warnings[execution?.reasoningStatus];
  return warning ? [warning] : [];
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
          const settings = {
            mode: reply.mode, text: reply.text || '收到你的消息了。', model: environment.LLM_MODEL || '',
            base: environment.LLM_BASE_URL || '', secret: seal(this.key, environment.LLM_API_KEY),
          };
          await client.query('UPDATE console_model SET settings=$1,revision=1 WHERE revision=0', [settings]);
        }
      }
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }

  async smtpSettings() {
    const { rows } = await this.pool.query('SELECT smtp_secret FROM console_model WHERE singleton');
    const secret = rows[0].smtp_secret;
    return secret ? JSON.parse(unseal(this.key, secret)) : null;
  }

  async saveSmtpSettings(settings) {
    await this.pool.query('UPDATE console_model SET smtp_secret = $1 WHERE singleton', [settings ? seal(this.key, JSON.stringify(settings)) : '']);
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

  async allowed(slot, event, db) {
    const kind = event.kind === 'friend' ? 'friends' : 'groups';
    const sql = 'SELECT 1 FROM console_robots r JOIN console_grants g USING(account) '
      + 'WHERE r.slot=$1 AND r.enabled AND r.account=$2 AND g.kind=$3 AND g.target=$4' + (db ? ' FOR SHARE OF r,g' : '');
    return (await (db ?? this.pool).query(sql, [slot, event.account, kind, event.chat])).rowCount > 0;
  }

  async model() {
    const result = await this.pool.query('SELECT revision,settings FROM console_model WHERE singleton');
    const { revision, settings } = result.rows[0];
    return { systemPrompt: '', ...settings, agentPolicy: agentPolicy(settings.agentPolicy), revision };
  }

  publicModel(settings) {
    const { revision, mode, text, systemPrompt, base, model } = settings;
    const normalized = normalizePool(settings);
    const primary = normalized.find(item => item.enabled) ?? normalized[0];
    return {
      revision, mode, text, systemPrompt, base, model,
      agentPolicy: agentPolicy(settings.agentPolicy), agentPolicyBounds,
      pool: normalized.map(publicCandidate),
      reviewPool: normalizeReviewPool(settings)?.map(publicCandidate) ?? null,
      hasKey: Boolean(primary?.secret || settings.secret),
    };
  }

  answer(settings, text, ...args) {
    const decrypt = ({ secret, ...candidate }) => ({ ...candidate, apiKey: unseal(this.key, secret) });
    const pool = normalizePool(settings).map(decrypt);
    const reviewPool = normalizeReviewPool(settings)?.map(decrypt) ?? null;
    registerTraceSecrets([...pool, ...(reviewPool ?? [])].map(item => item.apiKey));
    const knowledge = settings.interviewAccountId ? this.knowledge?.interview?.(settings.interviewAccountId) : this.knowledge;
    return responder({ reply: settings }, { pool, reviewPool, knowledge })(text, ...args);
  }

  async testCandidate(input, previous) {
    const { role = 'generation' } = input;
    if (!['generation', 'review'].includes(role)) throw problem(422, '请选择有效的模型角色', { field: 'role' });
    const field = role === 'review' ? 'reviewPool' : 'pool';
    const prevById = byId(role === 'review' ? normalizeReviewPool(previous) ?? [] : normalizePool(previous));
    const promptState = { systemPrompt: previous.systemPrompt ?? '' };
    validateSystemPrompt(input, promptState);
    let raw;
    let location;
    if (Object.hasOwn(input, 'candidate')) {
      raw = input.candidate;
      location = candidateLocation(raw, 0);
    } else if (role === 'review') {
      throw problem(422, '未找到要测试的候选模型', { field });
    } else if (Array.isArray(input[field]) && input.candidateId) {
      const index = input[field].findIndex(item => item?.id === input.candidateId);
      if (index === -1) throw problem(422, '未找到要测试的候选模型', { field });
      raw = input[field][index];
      location = candidateLocation(raw, index);
    } else {
      raw = singleCandidate(input, [...prevById.values()]);
    }
    const resolved = validateCandidate(raw, prevById, this.key, location, undefined, field);
    const { secret, ...candidate } = resolved;
    const probe = { ...candidate, apiKey: unseal(this.key, secret) };
    const conflict = problem(409, '设置已被更新，请刷新后重试');
    const checkRevision = async () => {
      if ((await this.model()).revision !== previous.revision) throw conflict;
    };
    const started = performance.now();
    let execution;
    try {
      await traced('console', 'console', null, () =>
        probeCandidate(probe, role, replyRules(promptState), checkRevision, value => { execution = value; }), { capture: false });
    } catch (error) {
      if (error === conflict) throw conflict;
      const message = execution?.reasoningStatus === 'unsupported'
        ? '模型拒绝了推理强度设置，请检查该候选支持的强度'
        : '模型连接测试失败，请检查地址、模型名称、协议和 API Key';
      throw problem(502, message, execution?.http && { execution, warnings: probeWarnings(execution) });
    }
    return {
      ok: true,
      role,
      candidateId: resolved.id,
      protocol: resolved.protocol,
      hasKey: Boolean(resolved.secret),
      latencyMs: Math.round(performance.now() - started),
      execution,
      warnings: probeWarnings(execution),
      revision: previous.revision,
    };
  }

  async configure(input, save) {
    const previous = await this.model();
    if (input.revision !== previous.revision) throw problem(409, '设置已被更新，请刷新后重试');
    if (!save) return this.testCandidate(input, previous);
    const previousPool = normalizePool(previous);
    const prevById = byId(previousPool);
    if (!['fixed', 'model', 'knowledge'].includes(input.mode)) throw problem(422, '请选择回复模式', { field: 'mode' });
    if (typeof input.text !== 'string' || !input.text.trim() || input.text.length > 1500) {
      throw problem(422, '固定回复需为 1–1500 字', { field: 'text' });
    }
    const next = { ...previous, mode: input.mode, text: input.text.trim() };
    if (Object.hasOwn(input, 'agentPolicy')) next.agentPolicy = updateAgentPolicy(input.agentPolicy, previous.agentPolicy);
    delete next.revision;
    if (input.mode !== 'fixed' || Object.hasOwn(input, 'systemPrompt')) {
      validateSystemPrompt(input, next);
    }
    if (Object.hasOwn(input, 'reviewPool')) {
      next.reviewPool = input.reviewPool === null ? null
        : validatePool(input, 'reviewPool', byId(normalizeReviewPool(previous) ?? []), this.key);
    }
    if (Object.hasOwn(input, 'pool')) {
      next.pool = validatePool(input, 'pool', prevById, this.key);
      Object.assign(next, mirrorPrimary(next.pool));
    } else if (input.mode !== 'fixed' && (['base', 'model', 'apiKey'].some(field => Object.hasOwn(input, field))
      || !previousPool.some(item => item.enabled))) {
      const single = validateCandidate(singleCandidate(input, previousPool), prevById, this.key);
      next.pool = [single];
      Object.assign(next, mirrorPrimary(next.pool));
    }
    const result = await this.pool.query(
      'UPDATE console_model SET settings=$1,revision=revision+1 WHERE revision=$2',
      [next, previous.revision],
    );
    if (!result.rowCount) throw problem(409, '设置已被更新，请刷新后重试');
    const changed = !isDeepStrictEqual(previousPool, normalizePool(next));
    if (changed) poolCooldown.reset();
    if ((changed && next.reviewPool == null) || !isDeepStrictEqual(previous.reviewPool, next.reviewPool)) reviewPoolCooldown.reset();
    return this.publicModel({ ...next, revision: previous.revision + 1 });
  }
}
