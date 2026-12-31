import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { hashPassword, passwordRule, validNewPassword, verifyPassword } from './account-password.mjs';
import { validateDisplayName } from './account-profile.mjs';
import { normalizeAccountEmail } from './console-accounts.mjs';
import { problem } from './http-errors.mjs';
import { registrationProof } from './registration-proof.mjs';
import { normalizeTemporaryCode } from './temporary-access.mjs';
import { temporarySessionError } from './temporary-access-state.mjs';

const minute = 60000;
const sessionSeconds = 28800;
const unusedHash = `scrypt$v1$${'0'.repeat(32)}$${'0'.repeat(64)}`;
const token = req => req.headers.cookie?.match(/(?:^|;\s*)robot_session=([a-f0-9]{64})(?:;|$)/)?.[1];
export const credentialVersion = Symbol('credentialVersion');
export const accountSession = Symbol('accountSession');
const identity = ({ id, email, role }) => ({ id, email, role });
function sessionIdentity(account, temporary) {
  const result = { ...identity(account), mustChangePassword: account.must_change_password };
  if (temporary) {
    const { id, name, role, expiresAt } = temporary;
    result.temporaryAccess = { id, name, role, expiresAt };
  }
  return result;
}

function cookie(req, res, value, seconds) {
  const secure = req.socket.encrypted || req.headers.origin === `https://${req.headers.host}` ? '; Secure' : '';
  res.setHeader('Set-Cookie', `robot_session=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${seconds}${secure}`);
}

function sessionLiveness(now, sessionDeadline, temporary, remove) {
  const observers = new Set();
  let timeout, reason;
  const deadline = () => Math.min(sessionDeadline, temporary ? +temporary.expiresAt : Infinity);
  const expire = () => revoke(temporary && +temporary.expiresAt <= sessionDeadline ? 'expired' : 'session_expired');
  function schedule() {
    clearTimeout(timeout);
    timeout = setTimeout(expire, Math.max(0, deadline() - now())).unref();
  }
  schedule();

  function revoke(why = 'logout') {
    if (reason) return;
    reason = why;
    clearTimeout(timeout);
    const ended = remove(reason);
    for (const observer of observers) observer();
    observers.clear();
    return ended;
  }

  function live() {
    if (!reason && now() >= deadline()) expire();
    return !reason;
  }

  const viewer = {
    live, temporary: Boolean(temporary),
    failure: () => temporary ? temporarySessionError(reason) : problem(401, '请登录账号'),
    assertLive() {
      if (!live()) throw viewer.failure();
    },
    observe(observer) {
      if (live()) observers.add(observer);
      else observer();
      return () => observers.delete(observer);
    },
  };
  return { viewer, revoke, extend(expiresAt) {
    if (!reason && temporary && +expiresAt > +temporary.expiresAt) {
      temporary.expiresAt = expiresAt;
      schedule();
    }
  } };
}

function sessionStore(accounts, now, temporaryAccess) {
  const sessions = new Map();
  const endedTemporary = new Map();

  function capacity(req) {
    for (const entry of sessions.values()) entry.viewer.live();
    if (sessions.size >= 10000 && !sessions.has(token(req))) throw problem(503, '登录会话已满，请稍后重试');
  }

  function issue(req, res, account) {
    capacity(req);
    sessions.get(token(req))?.revoke('replaced');
    const key = randomBytes(32).toString('hex');
    const temporary = account.temporary;
    const sessionDeadline = now() + sessionSeconds * 1000;
    const liveness = sessionLiveness(now, sessionDeadline, temporary, reason => {
      sessions.delete(key);
      if (!temporary) return;
      endedTemporary.set(key, { reason, sessionDeadline });
      if (endedTemporary.size > 10000) endedTemporary.delete(endedTemporary.keys().next().value);
      const recorded = temporaryAccess.end(temporary.id, temporary.sessionId, reason);
      recorded.catch(() => {});
      return recorded;
    });
    sessions.set(key, { id: account.id, version: account.credential_version ?? 0, temporary, ...liveness });
    cookie(req, res, key, sessionSeconds);
    return sessionIdentity(account, temporary);
  }

  async function require(req, admin, recordActivity = true) {
    const key = token(req);
    const entry = sessions.get(key);
    if (!entry) {
      const ended = endedTemporary.get(key);
      if (ended && ended.sessionDeadline >= now()) throw temporarySessionError(ended.reason);
      endedTemporary.delete(key);
      throw problem(401, '请登录账号');
    }
    entry.viewer.assertLive();
    const account = await accounts.account(entry.id);
    await refreshTemporary(entry, recordActivity);
    if (account?.status !== 'active' || Boolean(account.is_temporary) !== Boolean(entry.temporary) ||
        entry.version !== (account.credential_version ?? 0)) await entry.revoke('revoked');
    entry.viewer.assertLive();
    if (admin && account.role !== 'admin') throw problem(403, '需要管理员权限');
    return Object.defineProperties(sessionIdentity(account, entry.temporary), {
      [credentialVersion]: { value: entry.version },
      [accountSession]: { value: entry.viewer },
    });
  }

  async function refreshTemporary(entry, recordActivity) {
    if (!entry.temporary) return;
    const state = await temporaryAccess.touch(entry.temporary.id, entry.temporary.sessionId, recordActivity);
    if (!state || state.reason) await entry.revoke(state?.reason ?? 'revoked');
    else entry.extend(state.expiresAt);
  }

  function revokeOlder(id, version, reason) {
    for (const entry of sessions.values()) if (entry.id === id && entry.version < version) entry.revoke(reason);
  }

  function updateTemporary({ accountId, version, reason, deadline }) {
    if (version !== undefined) revokeOlder(accountId, version, reason);
    if (deadline) for (const entry of sessions.values()) if (entry.id === accountId) entry.extend(deadline);
  }

  return { capacity, issue, require, revokeOlder, updateTemporary, async logout(req, res) {
    await sessions.get(token(req))?.revoke();
    cookie(req, res, '', 0);
  } };
}

function rateLimit(now, window, limits) {
  const counts = new Map();
  let interval;
  return (req, email) => {
    const current = Math.floor(now() / window);
    if (interval !== current) {
      counts.clear();
      interval = current;
    }
    const keys = ['all', `ip:${req.socket.remoteAddress}`];
    if (limits.length > 2) keys.push(`email:${email}`);
    if (keys.some((key, index) => (counts.get(key) ?? 0) >= limits[index])) throw problem(429, '请求过多，请稍后重试');
    for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  };
}

export function accountAuth(accounts, sendCode, { now = Date.now, temporaryAccess } = {}) {
  const session = sessionStore(accounts, now, temporaryAccess);
  const registration = registrationProof(now);
  const issueProofLimit = rateLimit(now, minute, [120, 30]);
  const verifyProofLimit = rateLimit(now, minute, [120, 30]);
  const challenges = new Map();
  const secret = randomBytes(32);
  const digest = (email, code) => createHmac('sha256', secret).update(`${email}\0${code}`).digest();
  const sendLimit = rateLimit(now, 10 * minute, [60, 12, 5]);
  const verifyLimit = rateLimit(now, 10 * minute, [200, 30, 15]);
  const loginLimit = rateLimit(now, minute, [40, 10, 5]);
  const changeLimit = rateLimit(now, minute, [40, 10, 5]);
  let passwordWork = 0;

  async function passwordJob(run) {
    if (passwordWork >= 2) throw problem(429, '请求过多，请稍后重试');
    passwordWork++;
    try { return await run(); }
    finally { passwordWork--; }
  }

  return {
    require: session.require,
    logout: session.logout,
    updateTemporary: session.updateTemporary,
    redeemTemporary: temporaryAccess && (async (req, res, data) => {
      const code = normalizeTemporaryCode(data.code);
      const lookup = code ? temporaryAccess.lookup(code) : null;
      loginLimit(req, lookup?.toString('hex') ?? 'invalid-pass');
      session.capacity(req);
      const account = lookup && await temporaryAccess.redeem(lookup, req, sessionSeconds);
      if (!account) throw problem(401, '通行证无效或已失效。', { code: 'TEMPORARY_ACCESS_INVALID' });
      try { return session.issue(req, res, account); }
      catch (error) {
        await temporaryAccess.end(account.temporary.id, account.temporary.sessionId, 'session_rejected');
        throw error;
      }
    }),
    profile: accounts.profile,
    setDisplayName: accounts.setDisplayName,
    avatar: accounts.avatar,
    setAvatar: accounts.setAvatar,
    async createAccount(actor, { email, role = 'user', temporaryPassword, ...extra }) {
      if (Object.keys(extra).length) throw problem(422, '仅可提交邮箱、角色和临时密码。');
      const address = normalizeAccountEmail(email);
      if (!address) throw problem(422, '请输入有效的电子邮箱地址。', { field: 'email' });
      if (!['user', 'admin'].includes(role)) throw problem(422, '请选择有效的角色。', { field: 'role' });
      if (!validNewPassword(temporaryPassword)) throw problem(422, passwordRule, { field: 'temporaryPassword' });
      const hash = await passwordJob(() => hashPassword(temporaryPassword));
      return accounts.create(actor.id, actor[credentialVersion], { email: address, role, hash }, actor[accountSession]);
    },
    async changeAccess(actor, id, change) {
      const { user, version } = await accounts.changeAccess(actor.id, actor[credentialVersion], id, change);
      if (version !== undefined) session.revokeOlder(id, version);
      return user;
    },
    async resetPassword(actor, id, temporaryPassword) {
      if (!validNewPassword(temporaryPassword)) throw problem(422, passwordRule, { field: 'temporaryPassword' });
      await passwordJob(async () => {
        const record = await accounts.password(id);
        if (!record) throw problem(404, '账号不存在。');
        const hash = await hashPassword(temporaryPassword);
        const version = await accounts.resetPassword(actor.id, actor[credentialVersion], id, record.credential_version, hash);
        session.revokeOlder(id, version);
      });
    },
    async changePassword(req, res, account, data) {
      changeLimit(req, account.id);
      if (!validNewPassword(data.newPassword)) throw problem(422, passwordRule, { field: 'newPassword' });
      const updated = await passwordJob(async () => {
        const record = await accounts.password(account.id);
        if (!record) throw problem(401, '请登录账号');
        if (record.credential_version !== account[credentialVersion]) throw problem(409, '密码已更改，请重新登录。');
        if (!await verifyPassword(data.currentPassword, record.password_hash)) {
          throw problem(422, '当前密码错误。', { field: 'currentPassword' });
        }
        if (record.must_change_password && data.currentPassword === data.newPassword) {
          throw problem(422, '新密码不能与临时密码相同。', { field: 'newPassword' });
        }
        const hash = await hashPassword(data.newPassword);
        const updated = await accounts.updatePassword(account.id, record.credential_version, hash);
        if (!updated) throw problem(409, '密码已更改，请重新登录。');
        return updated;
      });
      session.revokeOlder(account.id, updated.credential_version);
      session.logout(req, res);
    },
    async login(req, res, data) {
      const email = normalizeAccountEmail(data.email);
      loginLimit(req, email);
      if (!email) throw problem(401, '邮箱或密码错误');
      const account = await passwordJob(async () => {
        const record = await accounts.credentials(email);
        const matches = await verifyPassword(data.password, record?.password_hash ?? unusedHash);
        return record && accounts.recordLogin(record.id, record.credential_version, matches);
      });
      if (!account) throw problem(401, '邮箱或密码错误');
      return session.issue(req, res, account);
    },
    registrationChallenge(req) {
      issueProofLimit(req);
      return registration.issue();
    },
    async requestCode(req, data) {
      const email = normalizeAccountEmail(data.email);
      if (!email) throw problem(422, '请输入有效的电子邮箱地址');
      await registration.consume(data.altcha, () => verifyProofLimit(req));
      const time = now();
      for (const [address, challenge] of challenges) if (challenge.expires <= time) challenges.delete(address);
      const previous = challenges.get(email);
      if (previous && (previous.state === 'sending' || previous.resendAt > time)) {
        throw problem(429, '请等待一分钟后再次发送验证码');
      }
      sendLimit(req, email);
      let code, proof;
      do {
        code = String(randomInt(1000000)).padStart(6, '0');
        proof = digest(email, code);
      } while (previous && timingSafeEqual(proof, previous.digest));
      const challenge = {
        digest: proof, expires: time + 10 * minute, resendAt: time + minute,
        remaining: 5, state: 'sending',
      };
      challenges.set(email, challenge);
      try {
        await sendCode(email, code);
        challenge.state = 'ready';
      } catch {
        challenge.state = 'failed';
        throw problem(503, '暂时无法发送验证码，请稍后重试');
      }
    },
    async register(req, data) {
      const email = normalizeAccountEmail(data.email);
      verifyLimit(req, email);
      const challenge = challenges.get(email);
      if (challenge?.state !== 'ready' || challenge.expires <= now() || challenge.remaining <= 0) throw problem(422, '验证码无效或已过期');
      const code = data.code;
      if (typeof code !== 'string' || !/^\d{6}$/u.test(code) || !timingSafeEqual(digest(email, code), challenge.digest)) {
        challenge.remaining--;
        throw problem(422, '验证码无效或已过期');
      }
      if (!validNewPassword(data.password)) throw problem(422, passwordRule);
      const displayName = validateDisplayName(data.displayName);
      return passwordJob(async () => {
        challenge.remaining = 0;
        const account = await accounts.register(email, await hashPassword(data.password), displayName);
        if (!account) throw problem(409, '此邮箱已注册');
        return identity(account);
      });
    },
  };
}
