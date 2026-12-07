import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const derive = promisify(scrypt);
// The v1 identifier fixes the parameters. Stored data cannot request more work.
const params = { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };
const keyLength = 32;
const maxPasswordBytes = 1024;
const encodedHash = /^scrypt\$v1\$([0-9a-f]{32})\$([0-9a-f]{64})$/u;

function canEncode(password) {
  return typeof password === 'string' && password.length > 0 && password.length <= maxPasswordBytes
    && password.isWellFormed() && Buffer.byteLength(password, 'utf8') <= maxPasswordBytes;
}

export const passwordRule = '密码须为 8–20 位，包含英文字母、数字和英文标点，不能含空格。';

export function validNewPassword(password) {
  return typeof password === 'string' && password.length >= 8 && password.length <= 20
    && !/[^\x21-\x7e]/u.test(password)
    && /[A-Za-z]/u.test(password) && /[0-9]/u.test(password) && /[^A-Za-z0-9]/u.test(password);
}

export async function hashPassword(password) {
  if (!validNewPassword(password)) throw new TypeError(passwordRule);
  const salt = randomBytes(16);
  const key = await derive(password, salt, keyLength, params);
  return `scrypt$v1$${salt.toString('hex')}$${key.toString('hex')}`;
}

export async function verifyPassword(password, hash) {
  if (!canEncode(password) || typeof hash !== 'string') return false;
  const match = encodedHash.exec(hash);
  if (!match) return false;
  const [, salt, expected] = match;
  const key = await derive(password, Buffer.from(salt, 'hex'), keyLength, params);
  return timingSafeEqual(key, Buffer.from(expected, 'hex'));
}
