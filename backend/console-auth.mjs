import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { hashPassword, passwordRule, validNewPassword, verifyPassword } from './account-password.mjs';
import { validateDisplayName } from './account-profile.mjs';
import { normalizeAccountEmail } from './console-accounts.mjs';
import { problem } from './http-errors.mjs';
import { registrationProof } from './registration-proof.mjs';

const minute = 60000;
const sessionSeconds = 28800;
const unusedHash = `scrypt$v1$${'0'.repeat(32)}$${'0'.repeat(64)}`;
const token = req => req.headers.cookie?.match(/(?:^|;\s*)robot_session=([a-f0-9]{64})(?:;|$)/)?.[1];
const credentialVersion = Symbol('credentialVersion');
export const accountSession = Symbol('accountSession');
const identity = ({ id, email, role }) => ({ id, email, role });

function cookie(req, res, value, seconds) {
  const secure = req.socket.encrypted || req.headers.origin === `https://${req.headers.host}` ? '; Secure' : '';
  res.setHeader('Set-Cookie', `robot_session=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${seconds}${secure}`);
}

function sessionLiveness(now, expires, remove) {
  const observers = new Set();
  const timeout = setTimeout(revoke, expires - now()).unref();
  let revoked = false;

  function revoke() {
    if (revoked) return;
    revoked = true;
    clearTimeout(timeout);
    remove();
    for (const observer of observers) observer();
    observers.clear();
  }

  function live() {
    if (!revoked && now() >= expires) revoke();
    return !revoked;
  }

  const viewer = {
    live,
    assertLive() {
      if (!live()) throw problem(401, '请登录账号');
    },
    observe(observer) {
      if (live()) observers.add(observer);
      else observer();
      return () => observers.delete(observer);
    },
  };
  return { viewer, revoke };
}

function sessionStore(accounts, now) {
  const sessions = new Map();
  return {
    issue(req, res, account) {
      const time = now();
      for (const entry of sessions.values()) entry.viewer.live();
      sessions.get(token(req))?.revoke();
      if (sessions.size >= 10000) throw problem(503, '登录会话已满，请稍后重试');
      const key = randomBytes(32).toString('hex');
      const liveness = sessionLiveness(now, time + sessionSeconds * 1000, () => sessions.delete(key));
      sessions.set(key, { id: account.id, version: account.credential_version ?? 0, ...liveness });
      cookie(req, res, key, sessionSeconds);
      return identity(account);
    },
    async require(req, admin) {
      const key = token(req);
      const entry = sessions.get(key);
      const account = entry?.viewer.live() && await accounts.account(entry.id);
      if (!account || !entry.viewer.live() || entry.version !== (account.credential_version ?? 0)) {
        entry?.revoke();
        throw problem(401, '请登录账号');
      }
      if (admin && account.role !== 'admin') throw problem(403, '需要管理员权限');
      return Object.defineProperties(identity(account), {
        [credentialVersion]: { value: entry.version },
        [accountSession]: { value: entry.viewer },
      });
    },
    logout(req, res) {
      sessions.get(token(req))?.revoke();
      cookie(req, res, '', 0);
    },
  };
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

export function accountAuth(accounts, sendCode, { now = Date.now } = {}) {
  const session = sessionStore(accounts, now);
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
    profile: accounts.profile,
    setDisplayName: accounts.setDisplayName,
    avatar: accounts.avatar,
    setAvatar: accounts.setAvatar,
    async changePassword(req, res, account, data) {
      changeLimit(req, account.id);
      if (!validNewPassword(data.newPassword)) throw problem(422, passwordRule, { field: 'newPassword' });
      await passwordJob(async () => {
        const record = await accounts.password(account.id);
        if (!record) throw problem(401, '请登录账号');
        if (record.credential_version !== account[credentialVersion]) throw problem(409, '密码已更改，请重新登录。');
        if (!await verifyPassword(data.currentPassword, record.password_hash)) {
          throw problem(422, '当前密码错误。', { field: 'currentPassword' });
        }
        const hash = await hashPassword(data.newPassword);
        if (!await accounts.updatePassword(account.id, record.credential_version, hash)) {
          throw problem(409, '密码已更改，请重新登录。');
        }
      });
      session.logout(req, res);
    },
    async login(req, res, data) {
      const email = normalizeAccountEmail(data.email);
      loginLimit(req, email);
      if (!email) throw problem(401, '邮箱或密码错误');
      const account = await passwordJob(async () => {
        const record = await accounts.credentials(email);
        const matches = await verifyPassword(data.password, record?.password_hash ?? unusedHash);
        return matches && record;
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
