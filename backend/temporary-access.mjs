import { createHmac, randomBytes } from 'node:crypto';
import { problem } from './http-errors.mjs';
import { withAccountWriteLock } from './account-management.mjs';
import { seal, unseal } from './console-store.mjs';
import { first, rows, withTransaction } from './storage-query.mjs';
import { lockWebAccount } from './web-requests.mjs';
import { accessEvent, accessHistory, accessSessionSummary, endAccessSessions, recordElapsedAccess } from './temporary-access-history.mjs';
import { temporaryStatus } from './temporary-access-state.mjs';
import { temporaryAccessSessions } from './temporary-access-sessions.mjs';
import { temporaryUsage } from './trace-query.mjs';

const hour = 3600000;
const activationWindow = 7 * 24 * hour;
const roles = ['user', 'demo_admin'];
const statuses = ['pending', 'active', 'expired', 'revoked'];

function fieldError(field) {
  return problem(422, '请检查通行证表单中的字段。', { field });
}

function afterHours(date, hours) {
  const result = new Date(+date + hours * hour);
  if (!Number.isSafeInteger(hours) || hours < 1 || !Number.isFinite(+result)) throw fieldError('hours');
  return result;
}

function displayText(value, max, field, optional = false) {
  if (typeof value !== 'string') throw fieldError(field);
  const trimmed = value.trim();
  if ((!optional && !trimmed) || [...trimmed].length > max || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(trimmed)) throw fieldError(field);
  return trimmed;
}

export function normalizeTemporaryCode(value) {
  if (typeof value !== 'string' || value.length > 64) return null;
  const input = value.trim().toUpperCase();
  const parts = /^RP-?([0-9A-F]{8})-?([0-9A-F]{8})-?([0-9A-F]{8})-?([0-9A-F]{8})$/u.exec(input);
  return parts ? 'RP-' + parts.slice(1).join('-') : null;
}

const conflict = () => problem(409, '通行证状态已变化，请刷新后重试。', { code: 'TEMPORARY_ACCESS_STALE' });
const missing = () => problem(404, '未找到通行证。');
const dbNow = async db => (await first(db, 'SELECT clock_timestamp() AS now')).now;

function publicPass(pass, now) {
  return {
    id: pass.id, name: pass.name, note: pass.note, role: pass.role, activation: pass.activation, revision: pass.revision,
    maskedCode: 'RP-••••-…-' + pass.suffix, status: temporaryStatus(pass, now), hours: Number(pass.duration_hours),
    createdAt: pass.created_at, activationDeadline: pass.activation_deadline, activatedAt: pass.activated_at, expiresAt: pass.expires_at,
    revokedAt: pass.revoked_at, deletedAt: pass.deleted_at, issuerEmail: pass.issuer_email,
  };
}

async function requireIssuer(db, actor) {
  const admin = await first(db, `SELECT email FROM console_accounts WHERE id=$1 AND credential_version=$2
    AND role='admin' AND status='active' AND NOT must_change_password AND NOT is_temporary FOR SHARE`, [actor.id, actor.version]);
  if (!admin) throw problem(403, '需要有效的管理员会话。');
  return admin.email;
}

function codeFactory(key) {
  const digest = code => createHmac('sha256', key).update('temporary-access\0' + code).digest();
  return {
    digest,
    create() {
      const code = 'RP-' + randomBytes(16).toString('hex').toUpperCase().match(/.{8}/gu).join('-');
      return { lookup: digest(code), secret: seal(key, code), suffix: code.slice(-4) };
    },
    reveal: pass => unseal(key, pass.secret),
  };
}

async function issue(db, codes, actor, data) {
  const name = displayText(data.name, 60, 'name');
  const note = displayText(data.note ?? '', 500, 'note', true);
  const activation = data.activation ?? 'first_login';
  if (!['first_login', 'immediate'].includes(activation)) throw fieldError('activation');
  if (!roles.includes(data.role)) throw fieldError('role');
  const issuerEmail = await requireIssuer(db, actor);
  const now = await dbNow(db);
  const deadline = afterHours(now, data.hours);
  const { id: accountId } = await first(db, `INSERT INTO console_accounts(is_temporary,display_name)
    VALUES (true,$1) RETURNING id`, [name]);
  const { lookup, secret, suffix } = codes.create();
  const immediate = activation === 'immediate';
  const pass = await first(db, `INSERT INTO temporary_passes(account_id,issuer_id,name,note,role,activation,duration_hours,
      created_at,activation_deadline,activated_at,expires_at,lookup,secret,suffix)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
  [accountId, actor.id, name, note, data.role, activation, data.hours, now, new Date(+now + activationWindow),
    immediate ? now : null, immediate ? deadline : null, lookup, secret, suffix]);
  await accessEvent(db, pass.id, 'issued', { actor: actor.id, detail: { activation, hours: data.hours } });
  return { pass: publicPass({ ...pass, issuer_email: issuerEmail }, now) };
}

async function list(db, { query, role, status, offset, limit }) {
  const now = await dbNow(db);
  const results = await rows(db, `SELECT p.*,a.email AS issuer_email FROM temporary_passes p
    JOIN console_accounts a ON a.id=p.issuer_id WHERE p.deleted_at IS NULL AND ($1::text IS NULL OR p.role=$1)
    AND (strpos(lower(p.name),lower($2))>0 OR strpos(lower(p.note),lower($2))>0 OR upper($2)=p.suffix OR $2='')
    AND ($3::text IS NULL OR $3=CASE WHEN p.revoked_at IS NOT NULL THEN 'revoked'
      WHEN coalesce(p.expires_at,p.activation_deadline)<=$4 THEN 'expired'
      WHEN p.activated_at IS NULL THEN 'pending' ELSE 'active' END)
    ORDER BY p.created_at DESC,p.id DESC LIMIT $5 OFFSET $6`, [role, query, status, now, limit + 1, offset]);
  return page('passes', results.map(pass => publicPass(pass, now)), offset, limit);
}

function page(key, items, offset, limit) {
  return { [key]: items.slice(0, limit), nextOffset: items.length > limit ? offset + limit : null };
}

export function temporaryAccessQuery(query, filters = false) {
  const offset = query.get('offset') ?? '0';
  const limit = query.get('limit') ?? '30';
  if (!/^\d{1,9}$/u.test(offset)) throw fieldError('offset');
  if (!/^(?:[1-9]|[1-4][0-9]|50)$/u.test(limit)) throw fieldError('limit');
  if (!filters) return { offset: Number(offset), limit: Number(limit) };
  const role = query.get('role');
  const status = query.get('status');
  if (role !== null && !roles.includes(role)) throw fieldError('role');
  if (status !== null && !statuses.includes(status)) throw fieldError('status');
  return { offset: Number(offset), limit: Number(limit), role, status, query: displayText(query.get('q') ?? '', 60, 'q', true) };
}

async function selectPass(db, id, locking = false) {
  const pass = await first(db, `SELECT p.*,a.email AS issuer_email FROM temporary_passes p
    JOIN console_accounts a ON a.id=p.issuer_id WHERE p.id=$1${locking ? ' FOR UPDATE OF p' : ''}`, [id]);
  if (!pass) throw missing();
  return pass;
}

async function detail(db, id, { offset, limit }) {
  const pass = await selectPass(db, id, true);
  const now = await dbNow(db);
  await recordElapsedAccess(db, pass, now);
  const history = await accessHistory(db, id, offset, limit);
  return {
    pass: publicPass(pass, now), accountId: pass.account_id, ...page('events', history, offset, limit),
    sessions: await accessSessionSummary(db, id),
  };
}

async function reveal(db, codes, pass, actor, data, now) {
  if (!['pending', 'active'].includes(temporaryStatus(pass, now))) throw conflict();
  const purpose = data.purpose ?? 'reveal';
  if (!['reveal', 'copy_code', 'copy_text'].includes(purpose)) throw fieldError('purpose');
  const code = codes.reveal(pass);
  await accessEvent(db, pass.id, 'secret_accessed', { actor: actor.id, detail: { purpose } });
  return { code, shareText: `请在登录页手动输入临时通行证 ${code}。` };
}

async function updateDuration(db, pass, actor, action, hours, now) {
  const extending = action === 'extend';
  if (temporaryStatus(pass, now) !== (extending ? 'active' : 'expired')) throw conflict();
  const deadline = afterHours(extending ? pass.expires_at : now, hours);
  const next = await first(db, `UPDATE temporary_passes SET duration_hours=$2,activated_at=$3,expires_at=$4,revision=revision+1
    WHERE id=$1 RETURNING *`, [pass.id, extending ? Number(pass.duration_hours) + hours : hours, extending ? pass.activated_at : now, deadline]);
  if (extending) {
    await db.query(`UPDATE temporary_pass_sessions SET expires_at=least(session_deadline,$2)
      WHERE pass_id=$1 AND ended_at IS NULL`, [pass.id, deadline]);
  }
  await accessEvent(db, pass.id, extending ? 'extended' : 'reactivated', { actor: actor.id, detail: { hours, expiresAt: deadline } });
  return { pass: publicPass({ ...next, issuer_email: pass.issuer_email }, now), accountId: pass.account_id, deadline };
}

async function invalidate(db, codes, pass, actor, action, now) {
  if (action === 'revoke' && pass.revoked_at) throw conflict();
  const { lookup, secret, suffix } = action === 'reissue' ? codes.create() : pass;
  const next = await first(db, `UPDATE temporary_passes SET revoked_at=$2,deleted_at=$3,lookup=$4,secret=$5,suffix=$6,
    revision=revision+1 WHERE id=$1 RETURNING *`, [pass.id, action === 'revoke' ? now : null, action === 'delete' ? now : null,
    action === 'delete' ? null : lookup, action === 'delete' ? null : secret, suffix]);
  const { credential_version: version } = await first(db, `UPDATE console_accounts SET credential_version=credential_version+1
    WHERE id=$1 RETURNING credential_version`, [pass.account_id]);
  const reason = { revoke: 'revoked', reissue: 'reissued', delete: 'deleted' }[action];
  await endAccessSessions(db, pass.id, now, reason);
  await accessEvent(db, pass.id, reason, { actor: actor.id });
  return { pass: publicPass({ ...next, issuer_email: pass.issuer_email }, now), accountId: pass.account_id, version, reason };
}

async function mutate(db, codes, actor, id, action, data) {
  await requireIssuer(db, actor);
  const { account_id: accountId } = await selectPass(db, id);
  await lockWebAccount(db, accountId);
  await db.query('SELECT id FROM console_accounts WHERE id=$1 FOR UPDATE', [accountId]);
  const pass = await selectPass(db, id, true);
  const now = await dbNow(db);
  if (pass.deleted_at) throw missing();
  if (pass.revision !== data.revision) throw conflict();
  await recordElapsedAccess(db, pass, now);
  if (action === 'reveal') return reveal(db, codes, pass, actor, data, now);
  if (action === 'extend' || action === 'reactivate') return updateDuration(db, pass, actor, action, data.hours, now);
  return invalidate(db, codes, pass, actor, action, now);
}

export function temporaryAccess(pool, key) {
  const codes = codeFactory(key);
  return {
    ...temporaryAccessSessions(pool),
    issue: (actor, data) => withAccountWriteLock(pool, db => issue(db, codes, actor, data)),
    list: filters => list(pool, filters),
    async detail(id, filters) {
      const { accountId, ...result } = await withTransaction(pool, db => detail(db, id, filters));
      return { ...result, usage: await temporaryUsage(pool, accountId) };
    },
    change: (actor, id, action, data) => withAccountWriteLock(pool, db => mutate(db, codes, actor, id, action, data)),
    lookup: codes.digest,
  };
}
