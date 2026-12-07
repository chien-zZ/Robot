import assert from 'node:assert/strict';
import test from 'node:test';
import { hashPassword, passwordRule, validNewPassword, verifyPassword } from '../account-password.mjs';
import { normalizeAccountEmail } from '../console-accounts.mjs';
import { passwordsMissingOneClass } from './account-fixtures.mjs';

test('account email normalization accepts a canonical address and rejects malformed input', () => {
  assert.equal(normalizeAccountEmail('  Person.Name+tag@Example.COM  '), 'person.name+tag@example.com');
  for (const input of [null, '', 'person', '@example.com', 'person@example', 'a..b@example.com',
    'person@-example.com', 'person@example-.com', 'person@exa_mple.com', 'person@例子.测试']) {
    assert.equal(normalizeAccountEmail(input), null, String(input));
  }
});

test('account password hashes use random salts and verify without exposing the password', async () => {
  const password = 'Correct-Horse-42!';
  const first = await hashPassword(password);
  const second = await hashPassword(password);
  assert.match(first, /^scrypt\$v1\$[0-9a-f]{32}\$[0-9a-f]{64}$/u);
  assert.notEqual(first, second);
  assert.equal(await verifyPassword(password, first), true);
  assert.equal(await verifyPassword('Incorrect-Horse-42!', first), false);
  assert.equal(await verifyPassword(password, 'plain-text-password'), false);
});

test('new passwords require an English letter, a digit and keyboard punctuation at lengths 8 through 20', async () => {
  assert.equal(passwordRule, '密码须为 8–20 位，包含英文字母、数字和英文标点，不能含空格。');
  for (const password of ['abcdef1!', 'ABCDEF1!', 'Console-Admin-2026!A', 'A1!~_+?=']) {
    assert.equal(validNewPassword(password), true, password);
  }
  for (const password of [
    ...passwordsMissingOneClass, null, 12345678, '', 'Abcde1!', 'Console-Admin-2026!AB',
    'Abcdef1! ', 'Abcdef1!\t', 'Abcdef1!\n', 'Abcdef1!\0', 'Abcdef1!\x7f', 'Abcdef1!\ud800',
    'Abcdef1!é', 'Abcdef1!１', 'Abcdef1！', 'Abcdef1!💡',
  ]) {
    assert.equal(validNewPassword(password), false, JSON.stringify(password));
  }
  await assert.rejects(hashPassword('Abcdefg8'), { name: 'TypeError', message: passwordRule });
  assert.equal(await verifyPassword('x'.repeat(15) + '\ud800', 'invalid'), false);
});
